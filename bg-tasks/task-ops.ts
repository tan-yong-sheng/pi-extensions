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
	sleep,
	allStatusSnapshot,
	statusSnapshot,
	type CliResult,
} from "./pueue-process.ts";
import {
	GROUP,
	displayId,
	groupTasks,
	isActiveTask,
	scopedTasks,
	taskSessionIdOf,
	taskState,
	type PueueTask,
} from "./task-state.ts";
import { wasReadinessSeen, withGroupMutationLock } from "./session-groups.ts";
import { expiredGroups, type ExpiredGroup } from "./group-expiry.ts";
import { positiveLimit } from "../lib/output-limits.ts";

const SESSION_GROUP_PREFIX = "pi-";
const SHUTDOWN_CLEANUP_TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Kill-switch: `BG_TASKS_JANITOR=0` disables the age-TTL sweep entirely. */
export const JANITOR_ENABLED = process.env.BG_TASKS_JANITOR !== "0";
/** Default age after which a fully idle session group is closed (days). */
export const JANITOR_TTL_DAYS = positiveLimit(process.env.BG_TASKS_JANITOR_TTL_DAYS, 3);
/**
 * Groups closed per sweep. The sweep holds the cross-process group lock, and
 * every group costs at least one daemon round-trip, so an unbounded backlog
 * would block dispatch proportionally. The remainder drains on later sessions.
 */
export const JANITOR_MAX_GROUPS = positiveLimit(process.env.BG_TASKS_JANITOR_MAX_GROUPS, 25);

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
				const { error } = await closeSessionGroup(groupName, signal);
				if (error) result.errors.push(error);
				else result.removed.push(groupName);
			} catch (error) {
				result.errors.push(`${groupName}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return result;
	}, signal);
}

/**
 * Drop a group after its finished rows are cleaned.
 *
 * Shared by the manual `action=cleanup` path and the age-TTL sweep so both
 * keep the same post-clean verification: `pueue group remove` refuses any
 * group that still holds rows, and `pueue clean` deliberately skips a finished
 * row that an unfinished task depends on — so a group can survive its own
 * clean, and removing it anyway would be the unsafe step. Returns an error
 * string, or null on success.
 *
 * `skipClean` takes the cheap path for a group already known to hold no rows:
 * `pueue clean` against an empty group is a no-op and the post-clean
 * verification always passes, so the single `group remove` is equivalent — and
 * the daemon still refuses if a task landed in the group meanwhile. This is
 * the path the steady ~2/day growth takes, so it is the one worth making cheap.
 */
export async function closeSessionGroup(
	groupName: string,
	signal?: AbortSignal,
	shouldAbort?: () => boolean,
	options: { skipClean?: boolean } = {},
): Promise<CloseGroupResult> {
	// Checked before the destructive call AND between clean and remove. A
	// session switch mid-batch invalidates the preserve set this group was
	// selected against, so the cheaper of the two steps is given up rather
	// than completing the pair under a stale decision.
	if (shouldAbort?.()) return { error: null, aborted: true };
	if (!options.skipClean) {
		const clean = await runPueue(["clean", "--group", groupName], signal);
		if (clean.code !== 0) return { error: `${groupName}: ${cliError(clean, "pueue clean").message}`, aborted: false };
		if (shouldAbort?.()) return { error: null, aborted: true };
		const afterClean = await statusSnapshot(signal, groupName);
		if (groupTasks(afterClean, groupName).length > 0) {
			return { error: `${groupName}: finished tasks remained after pueue clean`, aborted: false };
		}
		// One more await boundary between the snapshot and the remove.
		if (shouldAbort?.()) return { error: null, aborted: true };
	}
	const remove = await runPueue(["group", "remove", groupName], signal);
	return {
		error: remove.code === 0 ? null : `${groupName}: ${cliError(remove, "pueue group remove").message}`,
		aborted: false,
	};
}

/** Outcome of closing one candidate group, shared by both close paths. */
export type CloseGroupResult = { error: string | null; aborted: boolean };

export type ExpiryBatchResult = {
	removed: string[];
	deferred: number;
	aborted: boolean;
	errors: string[];
};

/**
 * Distinguish "the caller went away" from "this group failed".
 *
 * Message matching alone is not enough: a platform `AbortError` (fetch, DOM
 * signals) is usually named `AbortError` and reads "This operation was
 * aborted" — which never says "cancelled". The caller's own signal is the
 * strongest signal of all, since it is the reason the throw happened.
 */
function isAbort(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (!(error instanceof Error)) return false;
	return error.name === "AbortError" || /abort|cancel/i.test(error.message);
}

/** The sweep's orchestration, isolated from the daemon so it is testable.
 *
 * Owns the three decisions that are not the eligibility predicate: the
 * per-sweep cap, when to stop because the session changed under us, and how to
 * collect a partial outcome instead of throwing. `closeGroup` receives the
 * group's row count so the caller can take the cheap path for empty groups.
 */
export async function runExpiryBatch(
	candidates: ExpiredGroup[],
	closeGroup: (group: string, rows: number) => Promise<CloseGroupResult>,
	options: { maxGroups?: number; shouldAbort?: () => boolean; signal?: AbortSignal } = {},
): Promise<ExpiryBatchResult> {
	const result: ExpiryBatchResult = { removed: [], deferred: 0, aborted: false, errors: [] };
	const limit = options.maxGroups ?? JANITOR_MAX_GROUPS;
	const batch = limit > 0 ? candidates.slice(0, limit) : candidates;
	result.deferred = candidates.length - batch.length;
	for (const candidate of batch) {
		if (options.shouldAbort?.()) {
			result.aborted = true;
			break;
		}
		const outcome = await closeGroup(candidate.group, candidate.tasks).catch((error: unknown) => {
			// A thrown CLI call (cancellation, timeout, spawn failure) must not
			// abandon the groups already closed. A cancellation means the caller
			// went away, which is an abort; anything else is a collected failure
			// so the rest of the batch still drains.
			if (isAbort(error, options.signal)) return { error: null, aborted: true } satisfies CloseGroupResult;
			const message = error instanceof Error ? error.message : String(error);
			return { error: `${candidate.group}: ${message}`, aborted: false } satisfies CloseGroupResult;
		});
		if (outcome.aborted) {
			result.aborted = true;
			break;
		}
		if (outcome.error) result.errors.push(outcome.error);
		else result.removed.push(candidate.group);
	}
	return result;
}

export type GroupExpiryResult = {
	/** Groups closed by this sweep. */
	removed: string[];
	/** Groups left alone because they still hold active tasks. */
	heldActive: number;
	/** Eligible groups deferred by the per-sweep cap; next session drains them. */
	deferred: number;
	/** True when `shouldAbort` stopped the sweep before it finished. */
	aborted: boolean;
	errors: string[];
};

/**
 * Close session groups that are provably idle: no rows at all, or no active
 * task and every row finished longer than the TTL ago.
 *
 * Runs under the shared cross-process group lock so a concurrent dispatch
 * cannot slip a task into a group between the snapshot and `group remove`.
 * Every refusal is an outcome, not a failure — a session may be sweeping the
 * same group, or a group may vanish under us.
 */
export async function expireStaleGroups(
	preserveGroups: ReadonlySet<string>,
	options: {
		ttlDays?: number;
		nowMs?: number;
		maxGroups?: number;
		/**
		 * Re-checked before every group, not once at entry: the preserve set is
		 * computed from the session that started the sweep, and `/new` or
		 * `/resume` can replace the current session while we are mid-sweep. A
		 * stale preserve set would no longer include the *new* session's group.
		 */
		shouldAbort?: () => boolean;
		signal?: AbortSignal;
	} = {},
): Promise<GroupExpiryResult> {
	const result: GroupExpiryResult = { removed: [], heldActive: 0, deferred: 0, aborted: false, errors: [] };
	// Availability, not process-local readiness: a janitor that waited for this
	// session's first dispatch would never run in the case it exists for — a
	// fresh session that has not dispatched yet, next to groups a previous
	// session left behind. The probe is `runPueue`, not `ensureReady`, so it
	// never boots a daemon just to tidy it.
	if (!JANITOR_ENABLED || !getPueueBin()) return result;
	const ttlMs = (options.ttlDays ?? JANITOR_TTL_DAYS) * DAY_MS;
	if (!(ttlMs > 0)) return result;
	const signal = options.signal;
	return withGroupMutationLock(async () => {
		const groupsResult = await runPueue(["group", "--json"], signal);
		if (groupsResult.code !== 0) {
			// No reachable daemon means no groups exist to close, so this is the
			// expected fresh-machine case, not a failure worth recording. The
			// manual cleanup path still surfaces its own errors.
			return result;
		}
		const groups = Object.keys(parseJson<Record<string, unknown>>(groupsResult, "pueue group"));
		const state = await allStatusSnapshot(signal);
		// Fail closed. `tasks` is optional in the parsed shape, and treating a
		// missing map as "no tasks" would mark EVERY non-preserved session
		// group empty and close all of them.
		if (!state.tasks || typeof state.tasks !== "object" || Array.isArray(state.tasks)) {
			result.errors.push("pueue status returned no valid task map; expiry skipped");
			return result;
		}
		const rows = Object.values(state.tasks);
		const prefix = `${SESSION_GROUP_PREFIX}${GROUP}-`;
		const eligible = expiredGroups({
			groups,
			tasks: rows,
			preserve: preserveGroups,
			prefix,
			nowMs: options.nowMs ?? Date.now(),
			ttlMs,
		});
		const limit = options.maxGroups ?? JANITOR_MAX_GROUPS;
		const outcome = await runExpiryBatch(
			eligible,
			(group, rows) =>
				rows === 0
					? closeSessionGroup(group, signal, options.shouldAbort, { skipClean: true })
					: closeSessionGroup(group, signal, options.shouldAbort),
			{ maxGroups: limit, shouldAbort: options.shouldAbort, signal },
		);
		Object.assign(result, outcome);
		result.heldActive = groups.filter((group) =>
			group.startsWith(prefix) &&
			!preserveGroups.has(group) &&
			rows.some((task) => task.group === group && isActiveTask(task))
		).length;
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
		await sleep(100, signal);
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

export type CleanupResult = { stopped: number; failures: string[]; removedGroups: string[] };

export async function shouldRemoveShutdownGroup(
	ownSessionId: string,
	remainingOwnRows: number,
	foreignRows: number,
): Promise<boolean> {
	// Pure decision seam for the shutdown group-removal half of
	// stopSessionTasks: remove when no foreign row references the group,
	// regardless of own-row count. A zero-row group still goes through
	// closeSessionGroup (cheap skipClean path there is a no-op clean) so
	// the daemon-side refusal remains the final guard — an already-empty
	// group must not be left behind (OCR: remainingOwnRows > 0 blocked
	// exactly that case). Exported for tests; the daemon itself is
	// exercised by the isolated-daemon probe.
	return foreignRows === 0 && ownSessionId.length > 0;
}

export async function stopSessionTasks(
	sessionId: string,
	groupNames: string | readonly string[],
	options: { removeGroups?: boolean } = {},
): Promise<CleanupResult> {
	// A fresh Pi session may never have used Pueue. In that case there is no
	// daemon to clean up, and probing its socket only creates a misleading
	// shutdown error (notably when nono filtered XDG_RUNTIME_DIR).
	if (!sessionId || !getPueueBin() || !statusSnapshotOfGroupUsed()) return { stopped: 0, failures: [], removedGroups: [] };
	const groups = normalizeGroupNames(groupNames);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SHUTDOWN_CLEANUP_TIMEOUT_MS);
	try {
		return await withGroupMutationLock(async () => {
			const active = (await sessionTasks(sessionId, groups, controller.signal)).filter(isActiveTask);
			const failures: string[] = [];
			const removedGroups: string[] = [];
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
			// Shutdown group removal (opt-in via removeGroups): kill leaves
			// the session group behind as a husk holding finished rows,
			// so Ctrl+C-quit never tidies `pueue group`. Reuse the same
			// closeSessionGroup seam as cleanup + janitor: clean the
			// group's finished rows, verify empty, then remove. Foreign
			// tasks (another session sharing the group) abort the
			// removal via the snapshot check below — the daemon would
			// refuse a non-empty group anyway, so this is belt and
			// braces. Best effort: every refusal is a collected
			// failure, never a throw.
				if (options.removeGroups) {
					for (const groupName of groups) {
						try {
							const state = await statusSnapshot(controller.signal, groupName);
							const ownRows = groupTasks(state, groupName).filter((task) => taskSessionIdOf(task) === sessionId);
							const foreignRows = groupTasks(state, groupName).length - ownRows.length;
							if (!(await shouldRemoveShutdownGroup(sessionId, ownRows.length, foreignRows))) continue;
							const { error } = await closeSessionGroup(groupName, controller.signal);
							if (error) failures.push(error);
							else removedGroups.push(groupName);
						} catch (error) {
							failures.push(`${groupName}: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
				}
				return { stopped, failures, removedGroups };
		}, controller.signal);
	} catch (error) {
		return { stopped: 0, failures: [error instanceof Error ? error.message : String(error)], removedGroups: [] };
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
