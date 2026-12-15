// clean-line.test.ts
//
// The line a human actually reads: text that reaches a peer row, a
// notification or a log line goes through cleanLine first, and a
// terminal escape sequence must not survive it.

import { describe, expect, test } from "bun:test";
import { cleanLine } from "./protocol.ts";

describe("cleanLine", () => {
	test("an escape sequence is stripped whole, not just its ESC byte", () => {
		// Stripping the ESC byte alone leaves the parameters behind, so
		// the line would read as "[31mred [0m".
		expect(cleanLine("\u001b[31mred\u001b[0m")).toBe("red");
		expect(cleanLine("a\u001b]8;;http://evil\u0007b")).toBe("ab");
		expect(cleanLine("a\u001b]8;;http://evil\u001b\\b")).toBe("ab");
	});

	test("an OSC whose terminator never arrived loses its whole tail", () => {
		expect(cleanLine("a\u001b]8;;http://evil")).toBe("a");
		expect(cleanLine("a\u001b]8;;http://evil\u001b[31mz")).toBe("a");
	});

	test("a malformed OSC whose body carries an ESC loses its whole tail", () => {
		// The ESC is not a terminator here, so a pattern that stopped at it
		// would remove the introducer alone and leave the body on the line.
		expect(cleanLine("\u001b]payload\u001b[")).toBe("");
		expect(cleanLine("before\u001b]mid\u001b[after")).toBe("before");
		expect(cleanLine("\u001b]a\u001bb\u0007")).toBe("");
	});

	test("a colon-separated SGR colour loses its whole tail", () => {
		// The residue is printable, so a caller that strips only control
		// bytes would keep "[38:5:196m" and show it as text.
		expect(cleanLine("\u001b[38:5:196mred\u001b[0m")).toBe("red");
	});

	test("plain text is untouched, including text that is not ASCII", () => {
		expect(cleanLine("rewriting the registry")).toBe("rewriting the registry");
		expect(cleanLine("\u4f60\u597d")).toBe("\u4f60\u597d");
		expect(cleanLine("100% sure")).toBe("100% sure");
	});

	test("a control character becomes a space and the whitespace collapses", () => {
		expect(cleanLine("a\u0000b")).toBe("a b");
		expect(cleanLine("a\n\nb")).toBe("a b");
		expect(cleanLine("  padded  ")).toBe("padded");
	});

	test("the line is clamped by code points, not UTF-16 units", () => {
		expect(cleanLine("\u4f60\u597d\u4f60\u597d", 2)).toBe("\u4f60\u597d");
	});
});
