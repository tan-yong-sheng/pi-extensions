import type { BulkRestartMode } from "../backend/task-backend.ts";

/**
 * Modal state: which confirmation, if any, currently owns the keyboard.
 *
 * Why this module exists: the overlay used to hold its confirms as four
 * independent fields (`confirmClear`, `confirmStopId`, `confirmRestartId`,
 * `confirmRestartBulk`, plus `confirmBulkMode`/`bulkOffer`), and `handleInput`
 * decided which one applied by checking them in sequence. Two of them being set
 * at once was representable, and the `f` key meant "successful only" in one and
 * "watch live" in another — separated only by the order of the checks.
 *
 * A discriminated union makes both problems unrepresentable: there is at most
 * ONE modal, the type says which, and each variant carries exactly the data its
 * own keys need.
 *
 * Callers learn: `modal.kind` says what is armed, and `modalKey(modal, key)`
 * says what a keypress means. What stays inside: which keys each variant
 * accepts, and what each key resolves to. This module is pure — it returns an
 * INTENT, and the inspector performs it — so key routing is testable without a
 * backend, a daemon, or a render.
 */

/** What a key does inside a modal. */
export type ModalIntent =
	/** Not this modal's key: the caller must not act on it. */
	| { type: "ignore" }
	/** This modal handled the key and stays armed (e.g. an unbound key). */
	| { type: "swallow" }
	| { type: "cancel" }
	| { type: "clear"; successfulOnly: boolean }
	| { type: "stop"; taskId: number; silent: boolean }
	| { type: "restart"; taskId: number; bulk: BulkRestartMode | undefined };

export type Modal =
	| { kind: "clear" }
	| { kind: "stop"; taskId: number }
	/** `bulkOffer` is what the daemon scan found downstream, or null when the
	 * modal is single-option and `b` must be ignored. */
	| { kind: "restart"; taskId: number; bulkOffer: BulkRestartMode | null };

/** Keys that cancel any modal. */
const CANCEL_KEYS = new Set(["\u001b"]);

/** Does this key press correspond to `letter` (either case)? */
function is(key: string, letter: string): boolean {
	return key === letter || key === letter.toUpperCase();
}

/**
 * Resolve a keypress against the armed modal.
 *
 * The contract: a modal returns `ignore` ONLY for keys it does not own, and the
 * caller then falls through to the body/global keymaps. Everything else is
 * terminal — `swallow` included — because an armed confirmation must not leak
 * keystrokes to the overlay underneath.
 */
export function modalKey(modal: Modal, key: string): ModalIntent {
	if (CANCEL_KEYS.has(key)) return { type: "cancel" };

	switch (modal.kind) {
		case "clear":
			// `c` clears everything finished; `f` keeps failed/stopped. Both are
			// this modal's own vocabulary, which is why `f` cannot mean
			// "watch live" while this is armed.
			if (is(key, "c")) return { type: "clear", successfulOnly: false };
			if (is(key, "f")) return { type: "clear", successfulOnly: true };
			return { type: "swallow" };

		case "stop":
			// `k`/`y` stop with a reply to the agent; `x` kills silently.
			if (is(key, "k") || is(key, "y")) return { type: "stop", taskId: modal.taskId, silent: false };
			if (is(key, "x")) return { type: "stop", taskId: modal.taskId, silent: true };
			return { type: "swallow" };

		case "restart":
			// `r`/`y` restart just this task; `b` also restarts downstream, and is
			// only offered when the scan found something restartable there.
			if (is(key, "r") || is(key, "y")) return { type: "restart", taskId: modal.taskId, bulk: undefined };
			if (is(key, "b") && modal.bulkOffer !== null) {
				return { type: "restart", taskId: modal.taskId, bulk: modal.bulkOffer };
			}
			return { type: "swallow" };
	}
}

/** The key → intent for a body (non-modal) keypress is deliberately NOT here:
 * it depends on scroll position, selection and follow state, so it stays with
 * the inspector. This module owns only the modal layer, which is the part whose
 * precedence was implicit. */

/** Should this modal be dismissed because the task it acts on is gone or no
 * longer actionable? Poll ticks re-check this, so a confirm cannot outlive the
 * state that justified it.
 *
 * Takes the two predicates rather than a task list: the caller already holds
 * the live tasks and the state helpers, and threading a second snapshot through
 * this module would only let the two disagree. */
export function modalIsStale<T>(
	modal: Modal,
	find: (id: number) => T | undefined,
	isActive: (task: T) => boolean,
	isDone: (task: T) => boolean,
): boolean {
	// A clear confirm is about the whole list, not one task.
	if (modal.kind === "clear") return false;
	const task = find(modal.taskId);
	if (!task) return true;
	return modal.kind === "stop" ? !isActive(task) : !isDone(task);
}
