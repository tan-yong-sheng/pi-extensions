import {
	fileWorktreeRegistry,
	type WorktreeRecord,
	type WorktreeRegistryStore,
} from "../dispatch/worktree.ts";
import { bgTasksTmpDir, canonicalPath } from "../model/task-state.ts";

/**
 * Canonical-path registry lookup for one task.
 *
 * Why this module exists: it needs only the worktree registry and the tmp dir,
 * but it lived on `background-task-inspector.ts`. Once the Details pane got its
 * own module, that made Details → inspector → Details a circular import — the
 * inspector is the thing that must stay on top. The lookup is the piece with no
 * dependency on the inspector, so it moves out and the cycle disappears.
 *
 * Returns the record when the task runs inside a registered worktree, else
 * undefined. Best-effort and synchronous (file store); throws only on
 * unexpected failure, so callers guard.
 */
export function findWorktreeRecord(
	taskPath: string,
	store: WorktreeRegistryStore = fileWorktreeRegistry(bgTasksTmpDir()),
): WorktreeRecord | undefined {
	if (!taskPath) return undefined;
	const canonicalTaskPath = canonicalPath(taskPath);
	const records = store.load();
	return records.find((record) =>
		canonicalPath(record.path) === canonicalTaskPath,
	);
}
