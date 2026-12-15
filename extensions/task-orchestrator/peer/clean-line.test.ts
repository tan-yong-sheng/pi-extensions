// clean-line.test.ts
//
// The line a human actually reads: text that reaches a peer row, a
// notification or a log line goes through cleanLine first.
//
// The escape grammar itself is `stripTerminalSequences`, tested next to
// its own module in `lib/output-limits.test.ts`. What is unique here is
// the composition - strip, replace control and format characters,
// collapse whitespace, clamp by code points - and the order it runs in,
// so these cases pin the order and not the grammar.

import { describe, expect, test } from "bun:test";
import { cleanLine } from "./protocol.ts";

describe("cleanLine", () => {
	test("an escape sequence is stripped whole, not just its ESC byte", () => {
		// One representative per family: the grammar is not this file's job.
		// Stripping the ESC byte alone would leave the parameters behind, so
		// the line would read as "[31mred [0m".
		expect(cleanLine("\u001b[31mred\u001b[0m")).toBe("red");
		expect(cleanLine("a\u001b]8;;http://evil\u0007b")).toBe("ab");
		// And the C1 form, which the caller's own control-byte pass would
		// otherwise reduce to visible parameters.
		expect(cleanLine("a\u009d8;;url\u009cb")).toBe("ab");
	});

	test("an unterminated sequence ends at its own line, not at the end of the value", () => {
		// cleanLine runs on whole multi-line values, so an OSC that never
		// terminates must not swallow what the next line said.
		expect(cleanLine("one\ntwo\u001b]x\nthree")).toBe("one two three");
	});

	test("plain text is untouched, including text that is not ASCII", () => {
		expect(cleanLine("rewriting the registry")).toBe("rewriting the registry");
		expect(cleanLine("\u4f60\u597d")).toBe("\u4f60\u597d");
		expect(cleanLine("100% sure")).toBe("100% sure");
	});

	test("an empty string stays empty", () => {
		expect(cleanLine("")).toBe("");
	});

	test("a control character becomes a space and the whitespace collapses", () => {
		expect(cleanLine("a\u0000b")).toBe("a b");
		expect(cleanLine("a\n\nb")).toBe("a b");
		expect(cleanLine("  padded  ")).toBe("padded");
	});

	test("a format character becomes a space", () => {
		// The peer spec requires format characters such as ZWJ to be
		// replaced, not dropped: dropping one would join the characters
		// around it into a different grapheme.
		expect(cleanLine("a\u200db")).toBe("a b");
		expect(cleanLine("\u{1F469}\u200D\u{1F4BB}")).toBe("\u{1F469} \u{1F4BB}");
	});

	test("the default limit is the one the call sites get", () => {
		// Most callers pass no limit and rely on the 200-code-point default,
		// so a change to it would go unnoticed by the tests above.
		expect(cleanLine("a".repeat(150))).toBe("a".repeat(150));
		expect(cleanLine("a".repeat(200))).toBe("a".repeat(200));
		expect(cleanLine("a".repeat(201))).toBe("a".repeat(200));
	});

	test("the line is clamped by code points, not UTF-16 units", () => {
		// An astral character is two UTF-16 units but one code point, so a
		// unit-based slice would cut it in half and a code-point slice of
		// two would keep it whole.
		expect(cleanLine("\u{1F600}\u{1F600}\u{1F600}", 2)).toBe("\u{1F600}\u{1F600}");
	});

	test("the clamp applies after the sequence is stripped", () => {
		// The clamp counts what survives, so it runs last. Swapping the two
		// would spend the budget on the sequence's parameters: this line has
		// three printable characters, but their first three code points are
		// `ESC [ 3`, which is not text at all.
		expect(cleanLine("\u001b[31mabc", 3)).toBe("abc");
		expect(cleanLine("\u001b[31mred\u001b[0m", 10)).toBe("red");
		expect(cleanLine("abcdef", 0)).toBe("");
	});

	test("a control character is replaced after the strip, not before", () => {
		// The order matters the other way too: replacing control characters
		// first would turn the ESC into a space and leave "[31m" as text.
		expect(cleanLine("a\u001b[31mb")).toBe("ab");
	});
});
