import { describe, expect, test } from "bun:test";
import { type CursorState, stepCursor } from "./overlay-cursor.ts";

const start: CursorState = { selected: 0, peerIndex: -1, messagesFocused: false };

describe("stepCursor", () => {
	test("returns nothing when no row can be focused", () => {
		expect(stepCursor(start, 1, 0, 0, false)).toBeNull();
	});

	test("walks tasks then peers then Messages", () => {
		// Two tasks, two peers, one Messages row: indexes 0,1 tasks; 2,3 peers; 4 messages.
		expect(stepCursor({ selected: 0, peerIndex: -1, messagesFocused: false }, 1, 2, 2, true)).toEqual({
			selected: 1,
			peerIndex: -1,
			messagesFocused: false,
		});
		expect(stepCursor({ selected: 1, peerIndex: -1, messagesFocused: false }, 1, 2, 2, true)).toEqual({
			selected: 1,
			peerIndex: 0,
			messagesFocused: false,
		});
		expect(stepCursor({ selected: 1, peerIndex: 0, messagesFocused: false }, 1, 2, 2, true)).toEqual({
			selected: 1,
			peerIndex: 1,
			messagesFocused: false,
		});
		expect(stepCursor({ selected: 1, peerIndex: 1, messagesFocused: false }, 1, 2, 2, true)).toEqual({
			selected: 1,
			peerIndex: -1,
			messagesFocused: true,
		});
	});

	test("leaving the Messages row restores a task under the cursor", () => {
		expect(stepCursor({ selected: 0, peerIndex: -1, messagesFocused: true }, -1, 2, 2, true)).toEqual({
			selected: 1,
			peerIndex: 1,
			messagesFocused: false,
		});
	});

	test("clamps at both ends", () => {
		expect(stepCursor({ selected: 0, peerIndex: -1, messagesFocused: false }, -1, 2, 2, true)).toEqual({
			selected: 0,
			peerIndex: -1,
			messagesFocused: false,
		});
		expect(stepCursor({ selected: 1, peerIndex: -1, messagesFocused: true }, 1, 2, 2, true)).toEqual({
			selected: 1,
			peerIndex: -1,
			messagesFocused: true,
		});
	});

	test("drops focus on a Messages row that stopped rendering", () => {
		expect(stepCursor({ selected: 0, peerIndex: -1, messagesFocused: true }, 1, 2, 0, false)).toEqual({
			selected: 1,
			peerIndex: -1,
			messagesFocused: false,
		});
	});

	test("reaches peer rows with no tasks at all", () => {
		const moved = stepCursor(start, 1, 0, 1, false);
		expect(moved).toEqual({ selected: 0, peerIndex: 0, messagesFocused: false });
	});

	test("drops focus on a peer row that stopped rendering", () => {
		// The peer section was capped or the peer left: the focused row is
		// gone, so the cursor must fall back to the task rows.
		expect(stepCursor({ selected: 1, peerIndex: 1, messagesFocused: false }, -1, 2, 1, true)).toEqual({
			selected: 0,
			peerIndex: -1,
			messagesFocused: false,
		});
	});
});
