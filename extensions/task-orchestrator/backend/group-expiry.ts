// group-expiry.ts
//
// Pure eligibility for the age-TTL session-group sweep (plan: "Stale session
// cleanup", decided 2026-10-02). One deep module: given the daemon's group
// list plus every task row, decide which of OUR session groups are provably
// safe to close. No CLI, no I/O, no clock read — task-ops.ts owns the
// mutation and passes `nowMs`; session-groups.ts owns the lock.
//
// Why age and not owner-liveness: pi writes no durable "session closed" fact,
// and `--continue` resurrects the same session id in a NEW process, so a pid
// check reads a live resumed session as dead. Age is monotone and can only
// ever cost history, never in-flight work — a group with any active task
// (`running`/`paused`/`queued`/`stashed`) is never eligible, so its rows have
// no `end` timestamp to age in the first place. The check is still written
// explicitly rather than leaning on that coincidence.

import { isActiveTask, taskTiming, type PueueTask } from "../model/task-state.ts";

export type GroupExpiryInput = {
	/** Group names from the daemon (`pueue group --json` keys). */
	groups: string[];
	/** Every task row in the daemon (`pueue status --json`). */
	tasks: PueueTask[];
	/** Never close these — the current session's own groups. */
	preserve: ReadonlySet<string>;
	/** Only groups under this prefix are ours to close. */
	prefix: string;
	/** Injected clock, so the decision is testable. */
	nowMs: number;
	/** A group is only eligible once every row finished longer than this ago. */
	ttlMs: number;
};

export type ExpiredGroup = {
	group: string;
	/** Rows the sweep will clean; 0 means the group is already empty. */
	tasks: number;
	/** Newest row finish in the group — the instant the TTL was measured from. */
	newestFinishedAt?: string;
};

/**
 * Groups that may be cleaned and removed right now.
 *
 * - not ours, or preserved → never
 * - no rows at all → immediately (this is the steady growth)
 * - any active row → never (in-flight work)
 * - otherwise → only once the NEWEST row finished more than `ttlMs` ago, so one
 *   fresh task holds the whole group back
 * - an inactive row with no parsable `end` → never (safe direction: unknown age
 *   is not evidence of expiry)
 */
export function expiredGroups(input: GroupExpiryInput): ExpiredGroup[] {
	const { groups, preserve } = input;
	// One pass to bucket rows by group: this runs under the mutation lock, and
	// filtering the full task list per group is quadratic in groups x tasks.
	const tasksByGroup = new Map<string, PueueTask[]>();
	for (const task of input.tasks) {
		// `group` is optional on a task record; a row without one belongs to no
		// session group and can never be matched against a group name.
		if (typeof task.group !== "string") continue;
		const rows = tasksByGroup.get(task.group);
		if (rows) rows.push(task);
		else tasksByGroup.set(task.group, [task]);
	}
	const expired: ExpiredGroup[] = [];
	for (const group of groups) {
		if (!group.startsWith(input.prefix) || preserve.has(group)) continue;
		const eligible = expireOne(group, tasksByGroup.get(group) ?? [], input);
		if (eligible) expired.push(eligible);
	}
	return expired;
}

function expireOne(group: string, rows: PueueTask[], input: GroupExpiryInput): ExpiredGroup | undefined {
	if (rows.length === 0) return { group, tasks: 0 };
	if (rows.some(isActiveTask)) return undefined;
	let newestMs = Number.NEGATIVE_INFINITY;
	let newestIso: string | undefined;
	for (const row of rows) {
		const finishedAt = taskTiming(row).finishedAt;
		if (!finishedAt) return undefined;
		const parsed = Date.parse(finishedAt);
		if (!Number.isFinite(parsed)) return undefined;
		if (parsed > newestMs) {
			newestMs = parsed;
			newestIso = finishedAt;
		}
	}
	if (newestIso === undefined || input.nowMs - newestMs <= input.ttlMs) return undefined;
	return { group, tasks: rows.length, newestFinishedAt: newestIso };
}