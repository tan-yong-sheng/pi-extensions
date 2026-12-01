/** The overlay list's cursor space: tasks, then peers, then the Messages row.
 *
 * Pure on purpose: the three-way order is the part that breaks when a section
 * is added, and it is cheap to test without a rendered overlay.
 */

export interface CursorState {
	/** Index into the ordered task list. */
	selected: number;
	/** Index into the rendered peer rows, or -1 when no peer row is focused. */
	peerIndex: number;
	messagesFocused: boolean;
}

/**
 * Step the cursor by `delta` rows across tasks -> peers -> Messages.
 *
 * `taskCount` is the flat visual task order, `peerCount` what the last render
 * actually drew (the list may cap or hide peers), and `hasMessages` whether
 * the Messages row exists. Returns null when there is nothing to land on.
 */
export function stepCursor(
	state: CursorState,
	delta: number,
	taskCount: number,
	peerCount: number,
	hasMessages: boolean,
): CursorState | null {
	let { selected, peerIndex, messagesFocused } = state;
	// A focused row that stopped rendering would swallow the cursor.
	if (messagesFocused && !hasMessages) messagesFocused = false;
	// A peer row that is no longer drawn (the section was capped, the
	// terminal shrank, the peer left) cannot stay focused: the cursor would
	// point at nothing and no task row would draw its marker.
	if (peerIndex >= peerCount) peerIndex = -1;
	const messagesIndex = taskCount + peerCount;
	const rows = messagesIndex + (hasMessages ? 1 : 0);
	if (rows === 0) return null;
	// With no task rows there is no task index to start from: `selected`
	// would map to row 0, which is the first PEER row, so the first `s`
	// would step past the topmost peer. Start from -1 so the first step
	// lands on the first peer.
	const at = messagesFocused ? messagesIndex : peerIndex >= 0 ? taskCount + peerIndex : taskCount > 0 ? selected : -1;
	const next = Math.min(Math.max(0, at + delta), rows - 1);
	peerIndex = next >= taskCount && next < messagesIndex ? next - taskCount : -1;
	return {
		// Clamped so a peer or Messages row still leaves a task under the cursor.
		selected: Math.max(0, Math.min(next, taskCount - 1)),
		peerIndex,
		messagesFocused: hasMessages && next === messagesIndex,
	};
}
