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

	test("the text key is stable for a repeated body from one sender", () => {
		expect(textKeyFor("instance-a", "hello")).toBe(textKeyFor("instance-a", "hello"));
	});

	test("the text key separates senders and bodies", () => {
		expect(textKeyFor("instance-a", "hello")).not.toBe(textKeyFor("instance-b", "hello"));
		expect(textKeyFor("instance-a", "hello")).not.toBe(textKeyFor("instance-a", "hello "));
	});
});
