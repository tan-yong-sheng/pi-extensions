import type { TodoItem } from "./types.ts";

/**
 * Inverse dependency map: task id -> ids of the tasks it blocks.
 *
 * A task only ever names existing tasks as its blockers, so the map is built
 * from the task list itself and needs no separate bookkeeping.
 */
export function buildBlockMap(items: readonly TodoItem[]): Map<number, number[]> {
	const blocks = new Map<number, number[]>();
	for (const item of items) {
		for (const blockerId of item.blockedBy ?? []) {
			const existing = blocks.get(blockerId) ?? [];
			existing.push(item.id);
			blocks.set(blockerId, existing);
		}
	}
	return blocks;
}
