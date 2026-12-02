// awaiting-prompt.test.ts
//
// sessionHasUserPrompt decides the awaitingFirstPrompt flag the peer
// registration carries. Peer messages land as custom_message entries, so
// they must never count as the session's first prompt.

import { describe, expect, test } from "bun:test";
import { sessionHasUserPrompt } from "./awaiting-prompt.ts";

describe("sessionHasUserPrompt", () => {
	test("an empty session awaits its first prompt", () => {
		expect(sessionHasUserPrompt([])).toBe(false);
	});

	test("a user message entry ends the wait", () => {
		expect(sessionHasUserPrompt([{ type: "message", message: { role: "user" } }])).toBe(true);
	});

	test("assistant and tool entries do not count", () => {
		expect(
			sessionHasUserPrompt([
				{ type: "message", message: { role: "assistant" } },
				{ type: "message", message: { role: "toolResult" } },
			]),
		).toBe(false);
	});

	test("a peer message is a custom_message, never a prompt", () => {
		expect(sessionHasUserPrompt([{ type: "custom_message", customType: "peer-message" }])).toBe(false);
	});

	test("non-entry values are ignored", () => {
		expect(sessionHasUserPrompt([null, "x", { type: "message" }])).toBe(false);
	});
});
