// session-groups.ts
//
// Session group naming, migration, and mutation locking for bg-tasks
// (Step 3, C3 split part 2 of 3). One deep module: which pueue group(s) a
// session owns, how reloads adopt legacy groups, and how group creation is
// serialized across processes. Callers learn sessionGroups +
// resolveSessionGroups + withGroupMutationLock; hashes, legacy names, and
// lock files stay inside.
//
// Split from pueue-adapter.ts along the existing seam: nothing here knows
// about labels, task state, or delivery. Depends on pueue-process.ts for
// CLI + daemon readiness only.

import { createHash } from "node:crypto";
import {
	mkdirSync,
	rmSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	bgTasksTmpDir,
	ensureReady,
	parseJson,
	runPueue,
	statusSnapshot,
	type CliResult,
} from "./pueue-process.ts";
import { GROUP, PARALLEL, bgTasksTmpDir, groupTasks, taskSessionIdOf } from "./task-state.ts";

const SESSION_GROUP_PREFIX = "pi-";
const GROUP_LOCK_TIMEOUT_MS = 15_000;
const GROUP_LOCK_STALE_MS = 60_000;
const CLI_TIMEOUT_MS = 15_000;

const GROUP_LOCK_PATH = join(
	bgTasksTmpDir(),
	`pi-bg-tasks-${createHash("sha256")
		.update(`${GROUP}\0${process.env.PUEUE_CONFIG_PATH || ""}\0${process.env.PUEUE_PROFILE || ""}`)
		.digest("hex")
		.slice(0, 16)}.lock`,
);

const resolvedSessionGroups = new Map<string, string[]>();

// Fresh-session guard owner: stamped whenever the daemon is successfully
// ensured via group creation. task-ops reads it to skip daemon probing on
// shutdown when Pueue was never used. Lives here (not task-ops) so the seam
// stays one-directional: task-ops → session-groups, never the reverse.
let readinessSeen = false;
/** Stamp a successful daemon readiness (passed as ensureReady onReady). */
export function markReadinessSeen(): void {
	readinessSeen = true;
}
/** Was the daemon ever ensured through group creation? */
export function wasReadinessSeen(): boolean {
	return readinessSeen;
}

function preferredSessionGroup(sessionId: string): string {
	const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
	return `${SESSION_GROUP_PREFIX}${GROUP}-s-${digest}`;
}

/** The pre-isolation name, retained so reloads can adopt existing tasks. */
export function legacySessionGroup(sessionId: string): string {
	const base = GROUP;
	if (!sessionId) return base;
	return `${SESSION_GROUP_PREFIX}${base}-${sessionId.slice(-8)}`;
}

export function sessionGroups(sessionId: string): string[] {
	if (!sessionId) return [GROUP];
	return [...(resolvedSessionGroups.get(sessionId) || [preferredSessionGroup(sessionId)])];
}

export function sessionGroup(sessionId: string): string {
	return sessionGroups(sessionId)[0]!;
}

export function parseSessionGroup(groupName: string): string | undefined {
	const prefix = `${SESSION_GROUP_PREFIX}${GROUP}-`;
	if (!groupName.startsWith(prefix)) return undefined;
	const suffix = groupName.slice(prefix.length);
	if (/^s-[0-9a-f]{16}$/.test(suffix) || /^[0-9a-f]{8}$/.test(suffix)) return suffix;
	return undefined;
}

export type SessionGroupResolutionOptions = {
	startDaemon?: boolean;
	timeoutMs?: number;
};

/**
 * Resolve all groups that currently contain tasks for a session. Keeping both
 * names during migration prevents a pre-isolation task from becoming invisible
 * when a preferred group already exists.
 */
export async function resolveSessionGroups(
	sessionId: string,
	signal?: AbortSignal,
	options: SessionGroupResolutionOptions = {},
): Promise<string[]> {
	if (!sessionId) return [GROUP];
	const existing = resolvedSessionGroups.get(sessionId);
	if (existing) return [...existing];

	const preferred = preferredSessionGroup(sessionId);
	const legacy = legacySessionGroup(sessionId);
	const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS;
	let selected = [preferred];
	let inspected = false;
	try {
		if (options.startDaemon !== false) await ensureReady(signal);
		const groupsResult = await runPueue(["group", "--json"], signal, timeoutMs);
		if (groupsResult.code === 0) {
			inspected = true;
			const groups = parseJson<Record<string, unknown>>(groupsResult, "pueue group");
			const candidates = [preferred, legacy].filter((groupName, index, names) =>
				groups[groupName] !== undefined && names.indexOf(groupName) === index,
			);
			const withSessionTasks: string[] = [];
			for (const groupName of candidates) {
				try {
					const state = await statusSnapshot(signal, groupName, timeoutMs);
					if (groupTasks(state, groupName).some((task) => taskSessionIdOf(task) === sessionId)) {
						withSessionTasks.push(groupName);
					}
				} catch {
					// A single unreadable group must not hide the other migration group.
				}
			}
			if (withSessionTasks.length > 0) selected = withSessionTasks;
			else if (groups[preferred] === undefined && groups[legacy] !== undefined) selected = [legacy];
		}
	} catch {
		// Group resolution is best effort. The preferred isolated group is safe
		// when Pueue is unavailable or the legacy group cannot be inspected.
	}
	if (inspected) resolvedSessionGroups.set(sessionId, selected);
	return [...selected];
}

export async function resolveSessionGroup(
	sessionId: string,
	signal?: AbortSignal,
	options?: SessionGroupResolutionOptions,
): Promise<string> {
	return (await resolveSessionGroups(sessionId, signal, options))[0]!;
}

export function forgetSessionGroup(sessionId: string): void {
	resolvedSessionGroups.delete(sessionId);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function staleGroupLock(): boolean {
	try {
		const ownerPath = join(GROUP_LOCK_PATH, "owner");
		const owner = Number.parseInt(readFileSync(ownerPath, "utf8").trim(), 10);
		if (Number.isSafeInteger(owner) && owner > 0) {
			try {
				process.kill(owner, 0);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
				return false;
			}
		}
		return Date.now() - statSync(GROUP_LOCK_PATH).mtimeMs > GROUP_LOCK_STALE_MS;
	} catch {
		return false;
	}
}

async function acquireGroupLock(signal?: AbortSignal): Promise<void> {
	const deadline = Date.now() + GROUP_LOCK_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (signal?.aborted) throw new Error("cancelled");
		try {
			mkdirSync(GROUP_LOCK_PATH);
			try {
				writeFileSync(join(GROUP_LOCK_PATH, "owner"), String(process.pid));
			} catch (error) {
				rmSync(GROUP_LOCK_PATH, { recursive: true, force: true });
				throw error;
			}
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (staleGroupLock()) {
				try {
					rmSync(GROUP_LOCK_PATH, { recursive: true, force: true });
				} catch {
					// Another process may have released or replaced the lock.
				}
				continue;
			}
			await sleep(50, signal);
		}
	}
	throw new Error("timed out waiting for the background-task group lock");
}

/** Run group creation and a related enqueue operation atomically. */
export async function withGroupMutationLock<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	await acquireGroupLock(signal);
	try {
		return await operation();
	} finally {
		try {
			rmSync(GROUP_LOCK_PATH, { recursive: true, force: true });
		} catch {
			// The owner marker lets a later process recover a stale lock.
		}
	}
}

async function ensureGroupUnlocked(groupName: string, signal?: AbortSignal): Promise<void> {
	const result = await runPueue(["group", "--json"], signal);
	if (result.code !== 0) throw cliErrorOf(result, "pueue group");
	const groups = parseJson<Record<string, unknown>>(result, "pueue group");
	if (groups[groupName] !== undefined) {
		// Migrate only the stale 4-slot default (bumped to 16): intentional
		// per-group tuning (e.g. manual `pueue parallel 8`) must not be
		// overwritten on every dispatch. Best-effort update.
		const entry = groups[groupName] as Record<string, unknown>;
		const current = typeof entry.parallel_tasks === "number" ? entry.parallel_tasks : undefined;
		// Auto-migrate the legacy 4-slot default to the new 16. Deliberate
		// `pueue parallel 4` can be preserved with BG_TASKS_MIGRATE_PARALLEL=false.
		if (current === 4 && current !== PARALLEL && process.env.BG_TASKS_MIGRATE_PARALLEL !== "false") {
			try {
				const update = await runPueue(["parallel", String(PARALLEL), "--group", groupName], signal);
				if (update.code !== 0) throw cliErrorOf(update, "pueue parallel");
			} catch (error) {
				if (signal?.aborted) throw error;
				// Best-effort migration; group remains usable at old limit.
			}
		}
		return;
	}
	const create = await runPueue(["group", "add", groupName, "--parallel", String(PARALLEL)], signal);
	if (create.code !== 0) {
		const verify = await runPueue(["group", "--json"], signal);
		if (verify.code !== 0) throw cliErrorOf(create, "pueue group add");
		const current = parseJson<Record<string, unknown>>(verify, "pueue group");
		if (current[groupName] === undefined) throw cliErrorOf(create, "pueue group add");
	}
}

/** Run group creation and a related enqueue operation atomically. */
export async function ensureGroupAndRun<T>(
	groupName: string,
	operation: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	await ensureReady(signal, markReadinessSeen);
	return withGroupMutationLock(async () => {
		await ensureGroupUnlocked(groupName, signal);
		return operation();
	}, signal);
}

// Local error helper (kept local so the seam stays one-directional:
// module's seam one-directional: session-groups → {pueue-process,
// task-state}, never the reverse).
function cliErrorOf(result: CliResult, operation: string): Error {
	const detail = result.stderr.trim() || result.stdout.trim();
	return new Error(`${operation} failed${result.code === null ? "" : ` (exit ${result.code})`}: ${detail || "unknown Pueue error"}`);
}

