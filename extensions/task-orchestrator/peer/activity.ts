// activity.ts
//
// The counts-only activity a peer row shows (ADR-0013 territory): what the
// calling session can verify about each peer's background work. Kept in its
// own module so the aggregation is unit testable without a Pi runtime and
// without a Pueue daemon.
//
// The seam: callers pass a Pueue snapshot they already hold and the peer
// rows they are about to print; they get back per-peer annotation text.
// What stays inside: which states count as active, which label identifies
// the owning session, and the annotation format. Labels, commands,
// environment values, and task previews never leave this module, so the
// peer boundary stays counts-only.

import {
	isActiveTask,
	isManagedGroup,
	taskSessionIdOf,
	taskState,
	type PueueTask,
} from "../model/task-state.ts";

const PEER_ACTIVITY_ORDER: readonly string[] = ["running", "paused", "queued", "stashed"];

/** Keep only tasks from groups this extension manages.
 *
 * The Pueue daemon is shared across every session on the machine, so an
 * unrelated group's tasks must never reach the peer listing. Same rule the
 * task listing applies (`isManagedGroup`), applied before anything is
 * counted or attributed. */
export function managedPeerTasks(tasks: readonly PueueTask[]): PueueTask[] {
	return tasks.filter((task) => isManagedGroup(task.group));
}

/** Counts-only activity for `peer action="peers"`: pull-only, computed from
 * the caller's Pueue snapshot, and limited to state counts so labels,
 * commands, envs, and previews never cross the peer boundary.
 *
 * A peer with no active managed tasks gets NO entry at all, rather than an
 * `activity=none` annotation. The row should be quiet when there is nothing
 * to report: the counts are the only signal, and "none" is not a count. */
export function peerActivityAnnotations(
	peers: readonly { id: string; instanceId: string }[],
	tasks: readonly PueueTask[],
): Map<string, string> {
	const bySession = new Map<string, Map<string, number>>();
	for (const task of tasks) {
		if (!isActiveTask(task)) continue;
		const sessionId = taskSessionIdOf(task);
		if (!sessionId) continue;
		const state = taskState(task).state;
		let counts = bySession.get(sessionId);
		if (!counts) {
			counts = new Map();
			bySession.set(sessionId, counts);
		}
		counts.set(state, (counts.get(state) ?? 0) + 1);
	}
	const annotations = new Map<string, string>();
	for (const peer of peers) {
		const counts = bySession.get(peer.id);
		const parts = counts
			? [...counts.entries()]
					.filter(([, count]) => count > 0)
					.sort(([left], [right]) => {
						const leftRank = PEER_ACTIVITY_ORDER.indexOf(left);
						const rightRank = PEER_ACTIVITY_ORDER.indexOf(right);
						return (
							(leftRank < 0 ? PEER_ACTIVITY_ORDER.length : leftRank) -
								(rightRank < 0 ? PEER_ACTIVITY_ORDER.length : rightRank) || left.localeCompare(right)
						);
					})
					.map(([state, count]) => `${state}:${count}`)
			: [];
		// No active managed tasks → no annotation. The row stays clean.
		if (parts.length > 0) annotations.set(peer.instanceId, ` activity=${parts.join(",")}`);
	}
	return annotations;
}
