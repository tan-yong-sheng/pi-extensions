import { describe, expect, test } from "bun:test";
import { formatToolCall } from "./tool-call-format.ts";

/**
 * The formatter is shared by the inline subagent card and the overlay's
 * Details pane, and it is the ONE place that knows what a tool's arguments
 * look like. The log it also renders is untrusted JSON, so a malformed event
 * must degrade to a fallback — never throw inside the overlay's draw, where
 * an exception takes the whole pane down.
 */

/** Identity theme: assert wording, not colour. */
const plain = (_color: unknown, text: string) => text;

describe("formatToolCall", () => {
	test("a well-formed call renders the line both surfaces promise", () => {
		expect(formatToolCall("read", { path: "/a.ts", offset: 1, limit: 40 }, plain)).toBe("read /a.ts:1-40");
		expect(formatToolCall("bash", { command: "ls" }, plain)).toBe("$ ls");
	});

	test("a numeric path degrades to the fallback instead of throwing", () => {
		// `shortenPath` calls string methods on the path; a log event can
		// carry a number where a path belongs.
		expect(() => formatToolCall("read", { path: 42 }, plain)).not.toThrow();
		expect(formatToolCall("read", { path: 42 }, plain)).toContain("read ");
	});

	test("non-string command, content and pattern do not throw", () => {
		expect(() => formatToolCall("bash", { command: 7 }, plain)).not.toThrow();
		expect(() => formatToolCall("write", { path: "/x", content: 42 }, plain)).not.toThrow();
		expect(() => formatToolCall("find", { pattern: 7, path: 9 }, plain)).not.toThrow();
		expect(() => formatToolCall("grep", { pattern: 7 }, plain)).not.toThrow();
	});

	test("an unknown tool with no args still renders", () => {
		expect(() => formatToolCall("mystery", undefined as unknown as Record<string, unknown>, plain)).not.toThrow();
		expect(formatToolCall("mystery", {}, plain)).toContain("mystery");
	});

	test("a non-finite line range is ignored rather than printed", () => {
		const line = formatToolCall("read", { path: "/a.ts", offset: 1, limit: Number.NaN }, plain);
		expect(line).toBe("read /a.ts:1");
	});
});
