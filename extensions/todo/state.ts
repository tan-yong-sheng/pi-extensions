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
	if (typeof candidate.nextId !== "number" || !Number.isSafeInteger(candidate.nextId) || candidate.nextId < 1) {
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
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || ids.has(id)) return false;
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

	const statuses = new Map<number, TodoStatus>();
	for (const item of candidate.items) {
		if (typeof item !== "object" || item === null) continue;
		const id = (item as { id?: unknown }).id;
		const status = (item as { status?: unknown }).status;
		if (typeof id !== "number" || typeof status !== "string") continue;
		statuses.set(id, status as TodoStatus);
	}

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
		if (typeof id !== "number" || !Number.isSafeInteger(id) || seen.has(id)) return false;
		if (typeof text !== "string" || text.length === 0) return false;
		if (typeof status !== "string" || !STATUSES.has(status)) return false;
		if (note !== undefined && typeof note !== "string") return false;
		if (blockedBy !== undefined) {
			if (!Array.isArray(blockedBy)) return false;
			const seenBlockers = new Set<number>();
			for (const blockerId of blockedBy) {
				if (typeof blockerId !== "number" || !Number.isSafeInteger(blockerId)) return false;
				// The reducer deduplicates blockedBy on add; a snapshot with
				// repeats would render duplicated "blocks #…" markers.
				if (seenBlockers.has(blockerId)) return false;
				seenBlockers.add(blockerId);
				if (blockerId === id) return false;
				// Blockers are always created before the dependent task, so a
				// blocker with a greater ID names a task that did not exist
				// yet. Such a snapshot cannot come from valid reducer actions.
				if (blockerId >= id) return false;
				if (!ids.has(blockerId)) return false;
				const blockerStatus = statuses.get(blockerId);
				// A cancelled blocker can never be completed, so a live task
				// depending on it could never start. A terminal dependent is
				// harmless: it will never run again.
				if (status !== "cancelled" && status !== "completed" && blockerStatus === "cancelled") {
					return false;
				}
				// An in-progress task had all of its blockers completed when it
				// started. A snapshot that says otherwise would let `complete`
				// skip the dependency check.
				if (status === "in_progress" && blockerStatus !== "completed") return false;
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
	// The walk is iterative so a long dependency chain cannot exhaust the
	// JavaScript call stack and throw instead of returning a verdict.
	const done = new Set<number>();
	for (const start of ids) {
		if (done.has(start)) continue;
		const stack: { id: number; blockers: number[]; index: number }[] = [
			{ id: start, blockers: byId.get(start) ?? [], index: 0 },
		];
		const onPath = new Set<number>([start]);
		while (stack.length > 0) {
			const frame = stack[stack.length - 1]!;
			if (frame.index >= frame.blockers.length) {
				onPath.delete(frame.id);
				done.add(frame.id);
				stack.pop();
				continue;
			}
			const blockerId = frame.blockers[frame.index]!;
			frame.index += 1;
			if (done.has(blockerId)) continue;
			if (onPath.has(blockerId)) return false;
			onPath.add(blockerId);
			stack.push({ id: blockerId, blockers: byId.get(blockerId) ?? [], index: 0 });
		}
	}

	return true;
}
