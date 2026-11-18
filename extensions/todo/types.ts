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
