// keys.test.ts
//
// The dedup keys are a wire-level identity shared by the link layer and the
// admission policy. If the two formats drift apart, a retried message is
// admitted as new, so the format has one owner and one test.

import { describe, expect, test } from "bun:test";
import { messageKeyFor, textKeyFor } from "./protocol.ts";

describe("dedup keys", () => {
	test("the message key separates two sessions reusing a message id", () => {
		expect(messageKeyFor("instance-a", "m-1")).toBe("instance-a:m-1");
		expect(messageKeyFor("instance-b", "m-1")).not.toBe(messageKeyFor("instance-a", "m-1"));
	});

	test("the text key separates the same body under a different goal", () => {
		expect(textKeyFor("instance-a", "goal-1", "hello")).not.toBe(textKeyFor("instance-a", "goal-2", "hello"));
		expect(textKeyFor("instance-a", "goal-1", "hello")).toBe(textKeyFor("instance-a", "goal-1", "hello"));
	});

	test("the text key treats a missing goal as the empty goal", () => {
		expect(textKeyFor("instance-a", undefined, "hello")).toBe(textKeyFor("instance-a", "", "hello"));
	});
});
