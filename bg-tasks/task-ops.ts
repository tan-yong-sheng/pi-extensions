// task-ops.ts
//
// Daemon-side task operations for bg-tasks (Step 3, C3 split, second half).
// One deep module: stop/kill/remove one task, stop a session's tasks,
// clean up inactive session groups. Callers learn stopTask +
// stopSessionTasks + cleanupInactiveGroups; polling loops, abort plumbing,
// and group-name matching stay inside.
//
// Split from pueue-adapter.ts along the existing seam. Depends on
// pueue-process.ts (CLI), session-groups.ts (lock + group names), and
// task-state.ts (predicates + scoping) — never the reverse.

import {
	cliError,
	getPueueBin,
	parseJson,
	runPueue,
	statusSnapshot,
	type CliResult,
} from "./pueue-process.ts";
import {
	GROUP,
	displayId,
	groupTasks,
	isActiveTask,
	scopedTasks,
	taskState,
	type PueueTask,
} from "./task-state.ts";
import { wasReadinessSeen, withGroupMutationLock } from "./session-groups.ts";

const SESSION_GROUP_PREFIX = "pi-";
const SHUTDOWN_CLEANUP_TIMEOUT_MS = 10_000;

export type InactiveGroupCleanupResult = {
	removed: string[];
	preserved: Array<{ group: string; activeTasks: number }>;
	errors: string[];
};

/**
 * Remove explicitly requested session groups that contain no active tasks.
 * The current session group should be included in `preserveGroups` so a live
 * agent can continue submitting work without a group recreation race.
 */
export async function cleanupInactiveGroups(
	preserveGroups: ReadonlySet<string> = new Set(),
	signal?: AbortSignal,
): Promise<InactiveGroupCleanupResult> {
	return withGroupMutationLock(async () => {
		const result: InactiveGroupCleanupResult = { removed: [], preserved: [], errors: [] };
		const groupsResult = await runPueue(["group", "--json"], signal);
		if (groupsResult.code !== 0) throw cliError(groupsResult, "pueue group");
		const groups = parseJson<Record<string, unknown>>(groupsResult, "pueue group");
		for (const groupName of Object.keys(groups)) {
			if (!groupName.startsWith(`${SESSION_GROUP_PREFIX}${GROUP}-`) || preserveGroups.has(groupName)) continue;
			try {
				const state = await statusSnapshot(signal, groupName);
				const tasks = groupTasks(state, groupName);
				const activeTasks = tasks.filter(isActiveTask).length;
				if (activeTasks > 0) {
					result.preserved.push({ group: groupName, activeTasks });
					continue;
				}
				const clean = await runPueue(["clean", "--group", groupName], signal);
				if (clean.code !== 0) {
					result.errors.push(`${groupName}: ${cliError(clean, "pueue clean").message}`);
					continue;
				}
				const afterClean = await statusSnapshot(signal, groupName);
				if (groupTasks(afterClean, groupName).length > 0) {
					result.errors.push(`${groupName}: finished tasks remained after pueue clean`);
					continue;
				}
				const remove = await runPueue(["group", "remove", groupName], signal);
				if (remove.code === 0) result.removed.push(groupName);
				else result.errors.push(`${groupName}: ${cliError(remove, "pueue group remove").message}`);
			} catch (error) {
				result.errors.push(`${groupName}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return result;
	}, signal);
}

function normalizeGroupNames(groupNames: string | readonly string[]): string[] {
	return [...new Set(typeof groupNames === "string" ? [groupNames] : groupNames)];
}

export async function sessionTasks(
	sessionId: string | undefined,
	groupNames: readonly string[],
	signal?: AbortSignal,
): Promise<PueueTask[]> {
	const groups = normalizeGroupNames(groupNames);
	const states = await Promise.all(groups.map((groupName) => statusSnapshot(signal, groupName)));
	return states.flatMap((state, index) => scopedTasks(state, "session", sessionId, groups[index]));
}

async function waitForSessionTasksToStop(
	sessionId: string,
	groupNames: readonly string[],
	signal: AbortSignal,
): Promise<void> {
	while (true) {
		if (!(await sessionTasks(sessionId, groupNames, signal)).some(isActiveTask)) return;
		await new Promise<void>((resolve, reject) => {
			if (signal.aborted) {
				reject(new Error("cancelled"));
				return;
			}
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			}, 100);
			const onAbort = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				reject(new Error("cancelled"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}
}

/**
 * Stop a single task using Pueue's own process-group handling.
 *
 * Pueue's `kill --signal` option deliberately bypasses its process handling
 * and can leave the daemon in an invalid state, so this adapter never sends a
 * raw signal. Queued/stashed tasks have no running process and are removed.
 */
export async function stopTask(
	taskId: number,
	taskStateName: string,
	signal?: AbortSignal,
	_groupName?: string,
): Promise<CliResult> {
	if (taskStateName === "queued" || taskStateName === "stashed") {
		return runPueue(["remove", String(taskId)], signal);
	}
	return runPueue(["kill", String(taskId)], signal);
}

export type CleanupResult = { stopped: number; failures: string[] };

export async function stopSessionTasks(
	sessionId: string,
	groupNames: string | readonly string[],
): Promise<CleanupResult> {
	// A fresh Pi session may never have used Pueue. In that case there is no
	// daemon to clean up, and probing its socket only creates a misleading
	// shutdown error (notably when nono filtered XDG_RUNTIME_DIR).
	if (!sessionId || !getPueueBin() || !statusSnapshotOfGroupUsed()) return { stopped: 0, failures: [] };
	const groups = normalizeGroupNames(groupNames);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SHUTDOWN_CLEANUP_TIMEOUT_MS);
	try {
		return await withGroupMutationLock(async () => {
			const active = (await sessionTasks(sessionId, groups, controller.signal)).filter(isActiveTask);
			const failures: string[] = [];
			let stopped = 0;
			await Promise.all(active.map(async (task) => {
				const stateName = taskState(task).state;
				const operation = stateName === "queued" || stateName === "stashed" ? "remove" : "kill";
				try {
					const result = await stopTask(task.id, stateName, controller.signal, task.group || groups[0]);
					if (result.code !== 0) failures.push(`${displayId(task.id)}: ${cliError(result, `pueue ${operation}`).message}`);
					else stopped++;
				} catch (error) {
					failures.push(`${displayId(task.id)}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}));
			await waitForSessionTasksToStop(sessionId, groups, controller.signal);
			return { stopped, failures };
		}, controller.signal);
	} catch (error) {
		return { stopped: 0, failures: [error instanceof Error ? error.message : String(error)] };
	} finally {
		clearTimeout(timer);
	}
}

// Fresh-session guard: skip daemon probing when readiness never ran.
// Owned by session-groups (the only module that ensures the daemon via
// group creation); read here for the shutdown policy.
function statusSnapshotOfGroupUsed(): boolean {
	return wasReadinessSeen();
}
