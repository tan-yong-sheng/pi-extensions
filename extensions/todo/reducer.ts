import { formatTodoList } from "./list-view.ts";
import type { TodoAction, TodoActionResult, TodoItem, TodoState } from "./types.ts";

export interface ReducerOptions {
	/**
	 * Whether multiple tasks are allowed to be in_progress simultaneously.
	 * Default: true (for multi-task / parallel subagents or background tasks).
	 * If false: starting a task requires that no other task is currently in_progress.
	 */
	allowParallelInProgress?: boolean;
}

/**
 * Pure state reducer enforcing the legal transition rules:
 *
 * 1. add:
 *    - requires text
 *    - creates task in "pending" status
 *
 * 2. start:
 *    - requires valid task ID(s)
 *    - transitions task from "pending" to "in_progress"
 *    - if already "in_progress", idempotent success
 *    - if "completed" or "cancelled", fails: cannot restart without explicit workflow
 *    - if !allowParallelInProgress and another task is already in_progress, fails
 *
 * 3. complete:
 *    - requires valid task ID
 *    - transitions task from "in_progress" to "completed"
 *    - if "pending", FAILS with descriptive error:
 *      "Task #X must be started (in_progress) before it can be completed."
 *      (This is the anti-batching rule: prevents ticking 8 tasks without progressing them!)
 *    - if already "completed", idempotent success
 *    - if "cancelled", fails
 *
 * 4. cancel:
 *    - requires valid task ID
 *    - transitions from "pending" or "in_progress" to "cancelled"
 *    - if already "cancelled", idempotent success
 *    - if "completed", fails
 *
 * 5. list:
 *    - read-only: reports the current tasks and leaves the state untouched
 *
 * 6. clear:
 *    - empties all tasks
 */
export function reduceTodo(
	state: TodoState,
	action: {
		type: TodoAction;
		text?: string;
		id?: number;
		ids?: number[];
		note?: string;
	},
	options: ReducerOptions = {},
): TodoActionResult {
	const allowParallel = options.allowParallelInProgress ?? true;

	switch (action.type) {
		case "add": {
			const text = action.text?.trim();
			if (!text) {
				return {
					success: false,
					error: "Task text is required for 'add'",
					message: "Failed to add task: empty text",
					state,
				};
			}

			const newItem: TodoItem = {
				id: state.nextId,
				text,
				status: "pending",
			};

			const nextState: TodoState = {
				items: [...state.items, newItem],
				nextId: state.nextId + 1,
			};

			return {
				success: true,
				message: `Added task #${newItem.id}: "${newItem.text}"`,
				state: nextState,
			};
		}

		case "start": {
			// Dedupe so a repeated id cannot trip the parallel guard or double-report.
			const targetIds = [
				...new Set(
					action.ids && action.ids.length > 0 ? action.ids : action.id !== undefined ? [action.id] : [],
				),
			];

			if (targetIds.length === 0) {
				return {
					success: false,
					error: "Task id or ids are required for 'start'",
					message: "Failed to start: no id provided",
					state,
				};
			}

			if (!allowParallel && targetIds.length > 1) {
				return {
					success: false,
					error: `Parallel in_progress is disabled; cannot start multiple tasks simultaneously (${targetIds.join(", ")})`,
					message: "Failed to start: parallel tasks not permitted",
					state,
				};
			}

			// Check if any target doesn't exist
			for (const id of targetIds) {
				const item = state.items.find((t) => t.id === id);
				if (!item) {
					return {
						success: false,
						error: `Task #${id} not found`,
						message: `Failed to start: task #${id} not found`,
						state,
					};
				}
				if (item.status === "completed") {
					return {
						success: false,
						error: `Task #${id} is already completed`,
						message: `Failed to start: task #${id} already completed`,
						state,
					};
				}
				if (item.status === "cancelled") {
					return {
						success: false,
						error: `Task #${id} is cancelled`,
						message: `Failed to start: task #${id} is cancelled`,
						state,
					};
				}
			}

			if (!allowParallel) {
				const existingActive = state.items.find((t) => t.status === "in_progress" && !targetIds.includes(t.id));
				if (existingActive) {
					return {
						success: false,
						error: `Task #${existingActive.id} is already in_progress. Complete or cancel it before starting another task.`,
						message: `Failed to start: task #${existingActive.id} is already active`,
						state,
					};
				}
			}

			const targetSet = new Set(targetIds);
			const nextItems = state.items.map((item) => {
				if (targetSet.has(item.id)) {
					return { ...item, status: "in_progress" as const };
				}
				return item;
			});

			const nextState: TodoState = {
				...state,
				items: nextItems,
			};

			const startedList = targetIds.map((id) => `#${id}`).join(", ");
			return {
				success: true,
				message: `Started task(s): ${startedList}`,
				state: nextState,
			};
		}

		case "complete": {
			if (action.id === undefined) {
				return {
					success: false,
					error: "Task id is required for 'complete'",
					message: "Failed to complete: no id provided",
					state,
				};
			}

			const item = state.items.find((t) => t.id === action.id);
			if (!item) {
				return {
					success: false,
					error: `Task #${action.id} not found`,
					message: `Failed to complete: task #${action.id} not found`,
					state,
				};
			}

			if (item.status === "completed") {
				// Idempotent
				return {
					success: true,
					message: `Task #${action.id} is already completed`,
					state,
				};
			}

			if (item.status === "cancelled") {
				return {
					success: false,
					error: `Task #${action.id} is cancelled and cannot be completed`,
					message: `Failed to complete: task #${action.id} is cancelled`,
					state,
				};
			}

			// Anti-batching enforcement:
			// A pending task cannot jump directly to completed!
			if (item.status === "pending") {
				return {
					success: false,
					error: `Task #${action.id} is in 'pending' status. You must start the task ('start' action) before marking it completed.`,
					message: `Rejected transition: task #${action.id} must be in_progress before completion`,
					state,
				};
			}

			// Transition in_progress -> completed
			const nextItems = state.items.map((t) => (t.id === action.id ? { ...t, status: "completed" as const } : t));

			const nextState: TodoState = {
				...state,
				items: nextItems,
			};

			return {
				success: true,
				message: `Completed task #${action.id}: "${item.text}"`,
				state: nextState,
			};
		}

		case "cancel": {
			if (action.id === undefined) {
				return {
					success: false,
					error: "Task id is required for 'cancel'",
					message: "Failed to cancel: no id provided",
					state,
				};
			}

			const item = state.items.find((t) => t.id === action.id);
			if (!item) {
				return {
					success: false,
					error: `Task #${action.id} not found`,
					message: `Failed to cancel: task #${action.id} not found`,
					state,
				};
			}

			if (item.status === "cancelled") {
				// A repeated cancel may be the completion guard supplying the rationale it
				// asked for; keep the state honest instead of silently discarding the note.
				const note = action.note?.trim();
				if (!note || item.note?.trim()) {
					return {
						success: true,
						message: `Task #${action.id} is already cancelled`,
						state,
					};
				}
				const noted: TodoState = {
					...state,
					items: state.items.map((t) => (t.id === action.id ? { ...t, note } : t)),
				};
				return {
					success: true,
					message: `Task #${action.id} is already cancelled (reason: ${note})`,
					state: noted,
				};
			}

			if (item.status === "completed") {
				return {
					success: false,
					error: `Task #${action.id} is already completed and cannot be cancelled`,
					message: `Failed to cancel: task #${action.id} is completed`,
					state,
				};
			}

			const nextItems = state.items.map((t) => {
				if (t.id === action.id) {
					const updated: TodoItem = { ...t, status: "cancelled" as const };
					if (action.note?.trim()) {
						updated.note = action.note.trim();
					}
					return updated;
				}
				return t;
			});

			const nextState: TodoState = {
				...state,
				items: nextItems,
			};

			const noteSuffix = action.note?.trim() ? ` (reason: ${action.note.trim()})` : "";
			return {
				success: true,
				message: `Cancelled task #${action.id}: "${item.text}"${noteSuffix}`,
				state: nextState,
			};
		}

		case "list": {
			// Read-only. The state is returned unchanged so a caller can diff it,
			// and the message is the model-visible rendering of the same list.
			return {
				success: true,
				message: formatTodoList(state),
				state,
			};
		}

		case "clear": {
			const count = state.items.length;
			const nextState: TodoState = {
				items: [],
				nextId: 1,
			};

			return {
				success: true,
				message: `Cleared ${count} task(s)`,
				state: nextState,
			};
		}

		default: {
			const unhandled = action.type as string;
			return {
				success: false,
				error: `Unknown action type: ${unhandled}`,
				message: `Unknown action: ${unhandled}`,
				state,
			};
		}
	}
}
