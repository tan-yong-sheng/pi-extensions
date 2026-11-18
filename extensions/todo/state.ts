import type { TodoState, TodoStatus } from "./types.ts";

const STATUSES: ReadonlySet<string> = new Set<TodoStatus>([
	"pending",
	"in_progress",
	"completed",
	"cancelled",
]);

/**
 * Narrow a persisted `details.state` back to a {@link TodoState}.
 *
 * Replayed entries are untrusted input: a snapshot written by an older build, a
 * hand-edited session file, or a different tool's `details` can carry any shape.
 * Accept only a fully valid list so a malformed snapshot is ignored instead of
 * crashing the widget or the next action.
 */
export function isTodoState(value: unknown): value is TodoState {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as { items?: unknown; nextId?: unknown };
	if (!Array.isArray(candidate.items)) return false;
	if (typeof candidate.nextId !== "number" || !Number.isInteger(candidate.nextId) || candidate.nextId < 1) {
		return false;
	}

	// The ID set is known only after every item is read, so the dependency
	// references are checked in a second pass: a blockedBy that names a task
	// that is not in the snapshot, or the task itself, would leave the task
	// permanently unstartable after a replay.
	const ids = new Set<number>();
	for (const item of candidate.items) {
		if (typeof item !== "object" || item === null) return false;
		const id = (item as { id?: unknown }).id;
		if (typeof id !== "number" || !Number.isInteger(id) || ids.has(id)) return false;
		ids.add(id);
	}

	// The next ID must be unused and greater than every existing ID, so a new
	// task can never collide with an old one and a dependency can never name
	// a task that does not exist yet.
	let maxId = 0;
	for (const id of ids) {
		if (id > maxId) maxId = id;
	}
	if (candidate.nextId <= maxId) return false;

	const seen = new Set<number>();
	for (const item of candidate.items) {
		if (typeof item !== "object" || item === null) return false;
		const { id, text, status, note, blockedBy, group } = item as {
			id?: unknown;
			text?: unknown;
			status?: unknown;
			note?: unknown;
			blockedBy?: unknown;
			group?: unknown;
		};
		if (typeof id !== "number" || !Number.isInteger(id) || seen.has(id)) return false;
		if (typeof text !== "string" || text.length === 0) return false;
		if (typeof status !== "string" || !STATUSES.has(status)) return false;
		if (note !== undefined && typeof note !== "string") return false;
		if (blockedBy !== undefined) {
			if (!Array.isArray(blockedBy)) return false;
			for (const blockerId of blockedBy) {
				if (typeof blockerId !== "number" || !Number.isInteger(blockerId)) return false;
				if (blockerId === id) return false;
				if (!ids.has(blockerId)) return false;
			}
		}
		if (group !== undefined && typeof group !== "string") return false;
		seen.add(id);
	}

	// A dependency cycle would leave every task in it permanently unstartable,
	// so a snapshot that carries one is rejected instead of resumed.
	const byId = new Map<number, number[]>();
	for (const item of candidate.items as { id: number; blockedBy?: number[] }[]) {
		byId.set(item.id, item.blockedBy ?? []);
	}
	const visiting = new Set<number>();
	const done = new Set<number>();
	const hasCycle = (id: number): boolean => {
		if (done.has(id)) return false;
		if (visiting.has(id)) return true;
		visiting.add(id);
		for (const blockerId of byId.get(id) ?? []) {
			if (hasCycle(blockerId)) return true;
		}
		visiting.delete(id);
		done.add(id);
		return false;
	};
	for (const id of ids) {
		if (hasCycle(id)) return false;
	}

	return true;
}
