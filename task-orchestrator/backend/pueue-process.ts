// pueue-process.ts
//
// Pueue process + CLI plumbing for task-orchestrator (Step 3, C3 split part 1 of 3).
// One deep module: spawn the CLI, parse its JSON, boot the daemon.
// Callers learn runPueue + ensureReady + three parsers; timeouts, output
// caps, binary resolution, and daemon-start races stay inside.
//
// Split from pueue-adapter.ts along the existing seam: nothing here knows
// about sessions, groups, labels, or task state.

import { spawn } from "node:child_process";
import { boundedText, positiveLimit } from "../../lib/output-limits.ts";
import { resolveExecutable } from "../../lib/resolve-bin.ts";

export const MAX_MODEL_OUTPUT_CHARS = positiveLimit(
	process.env.BG_TASKS_MAX_OUTPUT_CHARS,
	100_000,
);
export const LOG_LINES = positiveLimit(process.env.BG_TASKS_LOG_LINES, 15);

/** Window for a SUBAGENT's log.
 *
 * A subagent's log is its `pi --mode json` event stream, and a complete tool
 * call is rare in it: measured on a real 2,375-line log, 38 of the lines were
 * `tool_execution_start` (1.6%) among 1,961 `message_update` noise events
 * (mostly thinking deltas). Tool calls sat a median of 35 lines apart and 114
 * lines apart at p90.
 *
 * So a window counted in RAW LINES is a coin flip: 15 lines held one tool
 * call, and when it held none the pane had nothing to turn into `→` rows and
 * fell back to printing the raw JSONL. 400 lines measured 11 complete tool
 * calls, and the bytes are dominated by the giant event lines near the end
 * either way (15 lines = 699 KB, 400 lines = 891 KB), so the wider window
 * costs ~12% more bytes than the 200-line one.
 *
 * Never `pueue log --full`: the daemon materialises the whole log as one
 * non-streamable JSON blob, and its own help warns that huge logs "can use
 * all of your machine's RAM". This is a bounded window, like every other.
 */
export const SUBAGENT_LOG_LINES = 400;
export const POLL_MS = positiveLimit(process.env.BG_TASKS_POLL_MS, 3_000);

const CLI_TIMEOUT_MS = 15_000;
const DAEMON_START_TIMEOUT_MS = 10_000;
const MAX_CLI_OUTPUT_CHARS = 8_000_000;
const INSTALL_HINT =
	"Install Pueue from https://github.com/Nukesor/pueue, then ensure both `pueue` and `pueued` are on PATH.";

export type CliResult = {
	code: number | null;
	stdout: string;
	stderr: string;
};

let pueueBin: string | null | undefined;
let pueuedBin: string | null | undefined;
let readiness: Promise<void> | null = null;
let daemonUsed = false;

export function getPueueBin(): string | null {
	if (pueueBin === undefined) {
		pueueBin = resolveExecutable({ names: ["pueue"], envVar: "BG_TASKS_PUEUE_BIN" });
	}
	return pueueBin;
}

export function getPueuedBin(): string | null {
	if (pueuedBin === undefined) {
		pueuedBin = resolveExecutable({ names: ["pueued"], envVar: "BG_TASKS_PUEUED_BIN" });
	}
	return pueuedBin;
}

export function modelText(text: string): string {
	return boundedText(text, MAX_MODEL_OUTPUT_CHARS, "background task output");
}

export async function runPueue(
	args: string[],
	signal?: AbortSignal,
	timeoutMs = CLI_TIMEOUT_MS,
): Promise<CliResult> {
	const bin = getPueueBin();
	if (!bin) throw new Error(`pueue executable was not found. ${INSTALL_HINT}`);
	if (signal?.aborted) throw new Error("cancelled");

	return new Promise((resolve, reject) => {
		const child = spawn(bin, ["--color", "never", ...args], {
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;
		const cleanup = () => {
			if (timer !== undefined) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (callback: () => void) => {
			if (settled) return;
			settled = true;
			cleanup();
			callback();
		};
		const terminate = () => {
			try {
				if (!child.killed) child.kill();
			} catch {
				// The process may already have exited.
			}
		};
		const onAbort = () => {
			terminate();
			finish(() => reject(new Error("cancelled")));
		};
		// timeoutMs <= 0 disables the timeout (used by pueue wait, which must outlive any task duration).
		const timer = timeoutMs > 0 ? setTimeout(() => {
			timedOut = true;
			terminate();
			finish(() => reject(new Error(`pueue command timed out after ${timeoutMs}ms`)));
		}, timeoutMs) : undefined;
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_CLI_OUTPUT_CHARS) {
				stdout += chunk.toString().slice(0, MAX_CLI_OUTPUT_CHARS - stdout.length);
			}
			if (stdout.length >= MAX_CLI_OUTPUT_CHARS) terminate();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_CLI_OUTPUT_CHARS) {
				stderr += chunk.toString().slice(0, MAX_CLI_OUTPUT_CHARS - stderr.length);
			}
		});
		child.on("error", (error: NodeJS.ErrnoException) => {
			finish(() => reject(new Error(`failed to run pueue: ${error.message}`)));
		});
		child.on("close", (code) => {
			if (timedOut || signal?.aborted) return;
			finish(() => resolve({ code, stdout, stderr }));
		});
	});
}

export function parseJson<T>(result: CliResult, label: string): T {
	const text = result.stdout.trim();
	if (!text) {
		throw new Error(`${label} returned no JSON (exit ${result.code ?? "?"}). ${result.stderr.trim()}`.trim());
	}
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new Error(`${label} returned invalid JSON (exit ${result.code ?? "?"}). ${text.slice(0, 500)}`);
	}
}

export function cliError(result: CliResult, operation: string): Error {
	const detail = result.stderr.trim() || result.stdout.trim();
	return new Error(`${operation} failed${result.code === null ? "" : ` (exit ${result.code})`}: ${detail || "unknown Pueue error"}`);
}

export type FollowHandle = { dispose(): void; done: Promise<number | null> };

/** Arg builder for `pueue follow -l` (unit-tested; spawn stays in `spawnFollow`). */
export function followArgs(taskId: number, lines: number): string[] {
	const safeLines = Number.isFinite(lines) ? Math.max(1, Math.floor(lines)) : 1;
	return ["follow", "-l", String(safeLines), String(taskId)];
}

/**
 * Long-lived `pueue follow -l` stream for one RUNNING task (`tail -f`).
 * No timeout — the caller owns the lifetime via `dispose()` (overlay `f`
 * toggle, selection change, unmount). Queued/stashed ids fail fast with
 * `I/O error` and done ids exit immediately; both surface via `done`,
 * never as stream data. Stderr stays out of the stream (daemon chatter).
 */
export function spawnFollow(
	taskId: number,
	lines: number,
	onData: (chunk: string) => void,
	signal?: AbortSignal,
): FollowHandle {
	const bin = getPueueBin();
	if (!bin) throw new Error(`pueue executable was not found. ${INSTALL_HINT}`);
	const child = spawn(bin, ["--color", "never", ...followArgs(taskId, lines)], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let settled = false;
	let resolveDone: (code: number | null) => void = () => {};
	const done = new Promise<number | null>((resolve) => { resolveDone = resolve; });
	const finish = (code: number | null) => {
		if (settled) return;
		settled = true;
		signal?.removeEventListener("abort", onAbort);
		resolveDone(code);
	};
	const onAbort = () => {
		try { if (!child.killed) child.kill(); } catch { /* already exited */ }
		finish(null);
	};
	// Pre-aborted signal: the listener would never fire, leaving the
	// long-lived child running despite cancellation (OCR medium).
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	child.stdout.on("data", (chunk: Buffer) => {
		try { onData(chunk.toString()); } catch { /* best-effort stream */ }
	});
	child.stderr.on("data", () => { /* daemon chatter stays out of the stream */ });
	child.on("error", () => finish(null));
	child.on("close", (code) => finish(code));
	return {
		done,
		dispose: () => {
			signal?.removeEventListener("abort", onAbort);
			try { if (!child.killed) child.kill(); } catch { /* already exited */ }
		},
	};
}

// Task-record types live in task-state.ts (the state-predicate owner).
import type { PueueState, PueueTask } from "../model/task-state.ts";

export async function statusSnapshot(
	signal?: AbortSignal,
	groupName?: string,
	timeoutMs = CLI_TIMEOUT_MS,
): Promise<PueueState> {
	const result = await runPueue(["status", "--json", "--group", groupName ?? "default"], signal, timeoutMs);
	if (result.code !== 0) throw cliError(result, "pueue status");
	return parseJson<PueueState>(result, "pueue status");
}

export async function allStatusSnapshot(signal?: AbortSignal): Promise<PueueState> {
	const result = await runPueue(["status", "--json"], signal);
	if (result.code !== 0) throw cliError(result, "pueue status");
	return parseJson<PueueState>(result, "pueue status");
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("cancelled"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(new Error("cancelled"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function waitForDaemon(signal?: AbortSignal): Promise<void> {
	const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
	let lastError = "";
	while (Date.now() < deadline) {
		try {
			const result = await runPueue(["status", "--json", "--group", "default"], signal);
			if (result.code === 0) return;
			lastError = result.stderr.trim() || result.stdout.trim();
		} catch (error) {
			if (signal?.aborted) throw error;
			lastError = error instanceof Error ? error.message : String(error);
		}
		await sleep(250, signal);
	}
	throw new Error(`pueued did not become ready. ${lastError}`.trim());
}

export async function ensureReady(signal?: AbortSignal, onReady?: () => void): Promise<void> {
	if (readiness) return readiness;
	readiness = (async () => {
		const probe = await runPueue(["status", "--json", "--group", "default"], signal);
		if (probe.code === 0) {
			daemonUsed = true;
			onReady?.();
			return;
		}
		const daemon = getPueuedBin();
		if (!daemon) throw new Error(`Pueue daemon is not running and pueued was not found. ${INSTALL_HINT}`);
		const child = spawn(daemon, ["--daemonize"], { stdio: "ignore", detached: true, env: process.env });
		child.on("error", () => {});
		child.unref();
		await waitForDaemon(signal);
		daemonUsed = true;
		onReady?.();
	})().catch((error) => {
		readiness = null;
		throw error;
	});
	return readiness;
}

/** Test hook: was the daemon ever booted/used through this module? */
export function wasDaemonUsed(): boolean {
	return daemonUsed;
}
