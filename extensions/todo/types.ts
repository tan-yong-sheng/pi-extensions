/**
 * Pure types of the todo domain.
 *
 * Distinct statuses representing the lifecycle of an item:
 * - pending: Not started yet.
 * - in_progress: Currently being actively worked on.
 * - completed: Successfully finished.
 * - cancelled: Abandoned or no longer relevant.
 */

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoItem {
	/** Unique numeric ID within the session */
	id: number;
	/** Short imperative description of the task */
	text: string;
	/** Current lifecycle status */
	status: TodoStatus;
	/** Optional rationale or note when cancelled */
	note?: string;
	/**
	 * IDs of tasks that must be completed before this one can be started.
	 *
	 * Set when the task is added; every id must already exist, so the graph
	 * can only grow by pointing a new task at older ones and stays acyclic.
	 */
	blockedBy?: number[];
	/**
	 * Optional free-text label for the task, e.g. a phase name ("design").
	 *
	 * Purely descriptive: the label carries no ordering or dependency meaning.
	 */
	group?: string;
}

export type TodoAction = "list" | "add" | "start" | "complete" | "cancel" | "clear";

export interface TodoState {
	items: TodoItem[];
	nextId: number;
}

export interface TodoActionResult {
	success: boolean;
	error?: string;
	message: string;
	state: TodoState;
}
