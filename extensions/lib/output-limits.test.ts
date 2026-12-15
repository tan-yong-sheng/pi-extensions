import { describe, expect, test } from "bun:test";
import {
	boundedTail,
	boundedText,
	cutByGrapheme,
	plainTextMultiline,
	positiveLimit,
	stripTerminalSequences,
} from "./output-limits.ts";

describe("plainTextMultiline", () => {
	test("returns an empty string unchanged", () => {
		expect(plainTextMultiline("")).toBe("");
	});

	test("keeps line breaks and strips the other control bytes", () => {
		expect(plainTextMultiline("a\nb")).toBe("a\nb");
		expect(plainTextMultiline("esc\x1b[31m")).toBe("esc");
		expect(plainTextMultiline("bel\x07")).toBe("bel");
		expect(plainTextMultiline("c1\x9b")).toBe("c1");
		expect(plainTextMultiline("cr\r")).toBe("cr");
	});
});

describe("boundedText", () => {
	test("returns short text unchanged", () => {
		expect(boundedText("hello", 100)).toBe("hello");
	});

	test("returns empty string for a non-positive limit", () => {
		expect(boundedText("hello", 0)).toBe("");
		expect(boundedText("hello", -1)).toBe("");
	});

	test("truncates and appends an explicit marker naming the label", () => {
		const out = boundedText("x".repeat(500), 100, "subagent result");
		expect(out.length).toBeLessThanOrEqual(100);
		expect(out).toContain("[subagent result truncated: 500 characters total]");
	});

	test("marker reports the pre-truncation length", () => {
		// The count must describe the original text, not the already-sliced one,
		// otherwise every nested truncation would under-report.
		const out = boundedText("y".repeat(1000), 200);
		expect(out).toContain("1000 characters total");
	});

	test("never exceeds the limit even when the marker alone is longer", () => {
		const longLabel = "l".repeat(500);
		const out = boundedText("z".repeat(900), 50, longLabel);
		expect(out.length).toBeLessThanOrEqual(50);
	});

	test("re-bounding already-bounded text is a no-op", () => {
		const once = boundedText("q".repeat(4000), 500, "overlay log");
		const twice = boundedText(once, 500, "overlay log");
		// `once` is already within the budget, so this takes the early return.
		// That is the property worth pinning: bounding must not re-truncate
		// its own output and stack a second marker on it.
		expect(twice).toBe(once);
	});

	test("truncates again when re-bounded under a smaller budget", () => {
		// The companion the previous test could not be: a second call with a
		// tighter cap does reach the truncation branch, and must re-truncate
		// rather than pass the first marker through unchanged.
		const once = boundedText("q".repeat(4000), 500, "overlay log");
		const twice = boundedText(once, 200, "overlay log");
		expect(twice.length).toBeLessThanOrEqual(200);
		expect(twice).not.toBe(once);
		expect(twice).toContain("truncated");
	});

	test("handles multi-byte characters without splitting the budget", () => {
		const out = boundedText("é".repeat(400), 101);
		expect(out.length).toBeLessThanOrEqual(101);
	});

	test("never ends the retained prefix on a lone surrogate from an astral character", () => {
		// é is one UTF-16 code unit, so the case above cannot reach this. An
		// emoji is a surrogate pair, and an odd cut offset lands between the
		// halves — which used to emit a broken code unit to the model.
		for (const maxChars of [59, 61, 63]) {
			const out = boundedText("😀".repeat(40), maxChars, "x");
			const prefix = out.split("\n\n[")[0] ?? "";
			expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(prefix)).toBe(false);
			expect(out.length).toBeLessThanOrEqual(maxChars);
		}
	});

	test("never ends on a lone surrogate when the label is the astral character", () => {
		// The marker branch cuts `marker`, not the source text, so a
		// caller-supplied label can split just as easily. This path was the
		// one the first fix missed: boundedText("long text here", 4, "😀")
		// returned "\n\n[\ud83d".
		for (const maxChars of [4, 5, 6]) {
			const out = boundedText("long text here", maxChars, "😀");
			expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false);
			expect(out.length).toBeLessThanOrEqual(maxChars);
		}
	});
});

describe("positiveLimit", () => {
	test("parses a positive integer", () => {
		expect(positiveLimit("5000", 10)).toBe(5000);
	});

	test("floors a fractional value", () => {
		expect(positiveLimit("12.9", 10)).toBe(12);
	});

	test.each([
		["undefined", undefined],
		["empty string", ""],
		["zero", "0"],
		["negative", "-5"],
		["non-numeric", "abc"],
		["NaN", "NaN"],
	])("falls back for %s", (_label, value) => {
		expect(positiveLimit(value, 42)).toBe(42);
	});
});
describe("boundedTail", () => {
	test("text inside the bound is untouched", () => {
		expect(boundedTail("hello", 100)).toBe("hello");
	});

	test("a non-positive bound yields nothing", () => {
		expect(boundedTail("hello", 0)).toBe("");
		expect(boundedTail("hello", -1)).toBe("");
	});

	test("it keeps the END, not the start", () => {
		const out = boundedTail("OLD".padEnd(500, ".") + "NEW", 120, "log");
		expect(out).toContain("NEW");
		expect(out).not.toContain("OLD");
	});

	test("the marker says how much was dropped and that the end survived", () => {
		const out = boundedTail("x".repeat(1000), 200, "overlay output");
		expect(out).toContain("overlay output truncated");
		expect(out).toContain("characters of 1000");
	});

	test("the count in the marker is the count that actually survived", () => {
		// The marker spends part of the budget, so a marker claiming the
		// WHOLE bound over-promises by its own length. The stated count must
		// be the number of source characters kept, or the pane lies about
		// how much of the log the reader is looking at.
		const source = "x".repeat(1000);
		const out = boundedTail(source, 200, "overlay output");
		const stated = Number(out.match(/showing the last (\d+) characters/)?.[1]);
		expect(Number.isFinite(stated)).toBe(true);
		expect(stated).toBeGreaterThan(0);
		const kept = out.slice(0, out.indexOf("\n\n["));
		expect(kept.length).toBe(stated);
		expect(kept).toBe(source.slice(source.length - stated));
	});

	test("a bound too small for the marker keeps the tail anyway", () => {
		// The marker used to be able to swallow the whole budget: a tiny
		// bound returned a truncated MARKER and no log at all, which is the
		// opposite of what a tail bound is for.
		const source = "HEAD".padEnd(500, ".") + "TAIL";
		const out = boundedTail(source, 40, "log");
		expect(out.length).toBeLessThanOrEqual(40);
		expect(out).toContain("TAIL");
		expect(out).not.toContain("HEAD");
	});

	test("the result never exceeds the bound", () => {
		const out = boundedTail("y".repeat(1000), 200);
		expect(out.length).toBeLessThanOrEqual(200);
	});

	test("the kept tail never starts on half an astral character", () => {
		const emoji = "\u{1F600}";
		const text = "a".repeat(200) + emoji;
		// Which bound lands the cut INSIDE the emoji depends on the marker's
		// own length, so sweep the bounds instead of pinning one: for some
		// values the kept tail starts on the low half, for others on the high
		// half, and a lone surrogate at the start is the broken outcome.
		for (let max = 40; max <= 120; max++) {
			const out = boundedTail(text, max);
			expect(out.length).toBeLessThanOrEqual(max);
			const first = out.codePointAt(0)!;
			const loneSurrogate = first >= 0xd800 && first <= 0xdfff;
			expect(loneSurrogate).toBe(false);
		}
	});
});

describe("cutByGrapheme", () => {
	test("returns short text unchanged", () => {
		expect(cutByGrapheme("hello", 10)).toBe("hello");
	});

	test("returns empty string for a non-positive limit", () => {
		expect(cutByGrapheme("hello", 0)).toBe("");
		expect(cutByGrapheme("hello", -1)).toBe("");
	});

	test("the cut never exceeds the limit", () => {
		expect(cutByGrapheme("x".repeat(100), 20).length).toBeLessThanOrEqual(20);
	});

	test("the cut never splits a grapheme cluster", () => {
		// A code-unit cut can land inside an astral pair, a base character
		// and its combining mark, or a ZWJ emoji sequence. The cut must
		// fall BETWEEN clusters, so the result is always a prefix that
		// the segmenter also produces.
		const prefixes = (value: string): string[] => {
			// "" is the empty cluster-aligned prefix: a budget too small
			// for the first cluster yields it.
			const out: string[] = [""];
			let current = "";
			for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
				current += segment;
				out.push(current);
			}
			return out;
		};
		for (const source of ["e\u0301".repeat(60), "\u{1F469}\u200D\u{1F4BB}".repeat(30), "\u{1F600}".repeat(30)]) {
			for (let max = 1; max <= 40; max++) {
				const out = cutByGrapheme(source, max);
				expect(out.length).toBeLessThanOrEqual(max);
				expect(prefixes(source)).toContain(out);
			}
		}
	});
});

describe("stripTerminalSequences", () => {
	test("removes a whole CSI, OSC and charset sequence, not just the ESC byte", () => {
		expect(stripTerminalSequences("\u001b[31mred\u001b[0m")).toBe("red");
		expect(stripTerminalSequences("\u001b]8;;http://evil\u0007click")).toBe("click");
		expect(stripTerminalSequences("\u001b(Bplain")).toBe("plain");
	});

	test("plain text passes through byte-identical", () => {
		expect(stripTerminalSequences("plain text")).toBe("plain text");
	});

	test("an OSC whose body carries an ESC is removed whole", () => {
		// The ESC is not a terminator here. A pattern that stopped at it
		// would remove the introducer alone and leave "]a b" on the line.
		expect(stripTerminalSequences("\u001b]a\u001bb\u0007")).toBe("");
	});

	test("an unterminated OSC is removed to the end of its line", () => {
		expect(stripTerminalSequences("\u001b]payload\u001b[")).toBe("");
		expect(stripTerminalSequences("before\u001b]mid\u001b[after")).toBe("before");
		expect(stripTerminalSequences("\u001b]unterminated")).toBe("");
	});

	test("a colon-separated CSI colour is removed whole", () => {
		// The SGR indexed-colour form uses colons, and a pattern that
		// stopped at the first letter left "[38:5:196m" on the line.
		expect(stripTerminalSequences("\u001b[38:5:196mred\u001b[0m")).toBe("red");
		expect(stripTerminalSequences("\u001b[1;38:2::255:0:128mred\u001b[0m")).toBe("red");
	});

	test("a private-mode and an intermediate-byte CSI are removed whole", () => {
		// Both use parameter or intermediate bytes the plain colour form does
		// not, so a pattern written for `[31m` alone leaves residue.
		expect(stripTerminalSequences("a\u001b[?25lb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b[1 qb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b[>0;276;0cb")).toBe("ab");
	});

	test("every charset designation is removed whole", () => {
		// G0 through G3 are designated by `( ) * +` and the 96-character sets by
		// `- . /`. A pattern covering only `(` and `)` left `*B` on the line.
		expect(stripTerminalSequences("a\u001b(Bb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b)Bb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b*Bb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b+Bb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b-Bb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b.Bb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b/Bb")).toBe("ab");
	});

	test("an OSC carrying a lone ESC ends at its real terminator", () => {
		// The lone ESC is body, not a terminator: running to the end of the
		// input on the first ESC ate the text that came after the sequence.
		expect(stripTerminalSequences("a\u001b]8;;url\u001bX\u001b\\b")).toBe("ab");
	});

	test("two adjacent OSCs are removed separately, not as one span", () => {
		// A greedy body would let the first introducer swallow everything up
		// to the second sequence's terminator, taking the text between them.
		expect(stripTerminalSequences("\u001b]8;;a\u001b\\b\u001b]9;;c\u0007d")).toBe("bd");
	});

	test("a C1 CSI and a C1 OSC are removed whole", () => {
		// A peer can send the single-byte C1 introducer instead of ESC-prefixed
		// ASCII. A pass written for ESC alone deleted the C1 byte and left the
		// parameters as visible text.
		expect(stripTerminalSequences("a\u009b31mred")).toBe("ared");
		expect(stripTerminalSequences("a\u009d8;;url\u009cb")).toBe("ab");
	});

	test("text that only looks like a sequence is left alone", () => {
		expect(stripTerminalSequences("a[31mred")).toBe("a[31mred");
		expect(stripTerminalSequences("100% sure")).toBe("100% sure");
	});

	test("a megabyte of unterminated introducers is stripped without hanging", () => {
		// Each OSC scan must advance to the next BEL or to the end of its
		// line, never rescan the rest of the input: cleanLine strips before
		// it truncates, so a peer controls this length. A quadratic pass
		// turned a 1 MB frame into a multi-second hang on every listing.
		// The assertion is the result, not a clock reading: a wall-clock
		// bound is flaky on a loaded CI runner, while a quadratic pass
		// trips the test timeout instead.
		const hostile = "\u001b]".repeat(500_000);
		expect(stripTerminalSequences(hostile)).toBe("");
		// The other two introducers, and a DCS holding the introducer the
		// OSC pass used to delete, so the DCS then ran to the end of the line.
		expect(stripTerminalSequences("\u001bP".repeat(500_000))).toBe("");
		expect(stripTerminalSequences("\u001b[".repeat(500_000))).toBe("");
		expect(stripTerminalSequences("\u001bP\u001b]".repeat(250_000))).toBe("");
	});

	test("a string control swallows an introducer inside its own body", () => {
		// Two passes let the OSC one delete the ST that the DCS one needed,
		// and the DCS then ran to the end of the line - deleting the visible
		// text after it. One pass over both forms in introducer order keeps
		// the body opaque.
		expect(stripTerminalSequences("\u001bP\u001b]8;;u\u001b\\text")).toBe("text");
		expect(stripTerminalSequences("a\u001b]x\u001bPbody\u001b\\y")).toBe("ay");
	});

	test("a sequence that never ends is bounded to its own line", () => {
		// The callers include whole multi-line outputs. An unterminated
		// sequence must not swallow the lines that follow it.
		expect(stripTerminalSequences("line one\nline two\u001b]x\nline three\nline four")).toBe(
			"line one\nline two\nline three\nline four",
		);
	});

	test("a DCS, SOS, PM and APC body is removed whole", () => {
		// These carry a body like OSC does, so a pass that handled only OSC
		// left the body on the line as printable text.
		expect(stripTerminalSequences("a\u001bPpayload\u001b\\b")).toBe("ab");
		expect(stripTerminalSequences("a\u001bXpayload\u001b\\b")).toBe("ab");
		expect(stripTerminalSequences("a\u001b^payload\u001b\\b")).toBe("ab");
		expect(stripTerminalSequences("a\u001b_payload\u001b\\b")).toBe("ab");
		// Their C1 forms too.
		expect(stripTerminalSequences("a\u0090payload\u009cb")).toBe("ab");
		expect(stripTerminalSequences("a\u009fpayload\u009cb")).toBe("ab");
	});

	test("a BEL ends an OSC but not a DCS body", () => {
		// ECMA-48 reserves BEL as an OSC terminator only. Treating it as
		// one for the other string controls cut the match short and left
		// the rest of the body, `b\u001b\\`, on the line.
		expect(stripTerminalSequences("a\u001b]x\u0007b")).toBe("ab");
		expect(stripTerminalSequences("a\u001bPx\u0007b\u001b\\")).toBe("a");
		expect(stripTerminalSequences("a\u001b^x\u0007b\u001b\\")).toBe("a");
	});

	test("an unterminated CSI is removed whole", () => {
		// A frame truncated mid-sequence leaves the introducer with no final
		// byte. The parameters would otherwise survive as printable text.
		expect(stripTerminalSequences("a\u001b[31")).toBe("a");
		// `l` is a final byte, so this one is terminated, not truncated.
		expect(stripTerminalSequences("a\u001b[?25lb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b[?25")).toBe("a");
	});

	test("a CSI cut off by a byte it cannot contain loses its parameters", () => {
		// A truncated frame can end on any byte, not just the end of the
		// input. The introducer and the bytes it claimed go; the byte that
		// stopped it stays, because it is the caller's to keep or remove -
		// this function strips sequences, not control bytes.
		expect(stripTerminalSequences("a\u001b[31\u0007b")).toBe("a\u0007b");
		expect(stripTerminalSequences("a\u001b[31\tb")).toBe("a\tb");
	});

	test("a truncated CSI does not eat the sequence after it", () => {
		// The tempting fix is to consume the byte that stopped the truncated
		// sequence. When that byte is an ESC it is the start of a real
		// sequence, and eating it turns the whole thing into residue.
		expect(stripTerminalSequences("a\u001b[3\u001b[1m")).toBe("a");
		expect(stripTerminalSequences("a\u001b[31\u009b0mb")).toBe("ab");
		// And when it is a glyph, the glyph is text and must survive.
		expect(stripTerminalSequences("a\u001b[31\u4e2d")).toBe("a\u4e2d");
	});

	test("an escape form this pass does not name is still removed whole", () => {
		// The ESC grammar is an introducer, then intermediates, then one
		// final byte. Matching it generically means a form nobody listed
		// here - a keypad mode, a two-byte private command - is still
		// stripped instead of surviving as printable residue.
		expect(stripTerminalSequences("a\u001b7b")).toBe("ab");
		expect(stripTerminalSequences("a\u001b%Gb")).toBe("ab");
		expect(stripTerminalSequences("a\u001b=b")).toBe("ab");
	});

	test("no escape byte survives, however malformed its sequence was", () => {
		// The ESC byte is what a terminal obeys, so a caller may not be left
		// holding one. A stray ESC is dropped on its own.
		expect(stripTerminalSequences("a\u001bb")).not.toContain("\u001b");
		expect(stripTerminalSequences("\u001b")).toBe("");
		expect(stripTerminalSequences("a\u001b\u001b[0mb")).toBe("ab");
	});

	test("an empty string stays empty", () => {
		expect(stripTerminalSequences("")).toBe("");
	});

	test("text after a terminated OSC is kept", () => {
		expect(stripTerminalSequences("\u001b]x\u001b\\y")).toBe("y");
		expect(stripTerminalSequences("\u001b]plain\u0007tail")).toBe("tail");
	});
});
