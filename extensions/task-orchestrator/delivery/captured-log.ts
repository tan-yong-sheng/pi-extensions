import type { PueueTask } from "../model/task-state.ts";

/** Report a captured child log to a consumer, isolating its failures.
 *
 * A consumer failure must not strand the completion: the notify still
 * goes out. Callers dedupe on their own side, because a re-enqueue
 * re-reads the log. */
export function reportCapturedLog(
	onLogCaptured: ((task: PueueTask, output: string) => void) | undefined,
	task: PueueTask,
	output: string | undefined,
): void {
	if (!output) return;
	try {
		onLogCaptured?.(task, output);
	} catch {
		// A consumer failure must not strand the completion.
	}
}
