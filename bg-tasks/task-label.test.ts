import { describe, expect, test } from "bun:test";
import { decode, encode, isValidChainId, mintChainId, parseCompletionMode, parsePriority, priorityArgs, parseDelay, delayArgs, type TaskTag } from "./task-label.ts";

describe("round-trip", () => {
	test("full tag survives encode/decode", () => {
		const tag: TaskTag = {
			sessionId: "s-1",
			completion: "follow-up",
			subagentAgent: "scout",
			subagentTaskPreview: "look around",
			subagentModel: "p/model",
			subagentThinking: "low",
			completionInstruction: "link A",
			chainAfter: [100, 103],
		};
		const label = encode(tag);
		expect(typeof label).toBe("string");
		expect(decode(label)).toEqual(tag);
	});

	test("empty tag encodes to undefined, decodes to follow-up", () => {
		expect(encode({})).toBeUndefined();
		expect(decode(undefined)).toEqual({ completion: "follow-up" });
		expect(decode("")).toEqual({ completion: "follow-up" });
	});
});

describe("sanitizing", () => {
	test("semicolons can't break the field grammar", () => {
		const label = encode({ sessionId: "s", completionInstruction: "a;b;c" })!;
		expect(label).not.toContain("a;b");
		expect(decode(label).completionInstruction).toBe("a,b,c");
	});

	test("long fields are capped like the dispatch paths cap them", () => {
		const long = "x".repeat(500);
		const note = encode({ sessionId: "s", completionInstruction: long })!;
		expect(decode(note).completionInstruction?.length).toBe(300);
		const model = encode({ sessionId: "s", subagentModel: long })!;
		expect(decode(model).subagentModel?.length).toBe(60);
		const preview = encode({ sessionId: "s", subagentTaskPreview: long })!;
		expect(decode(preview).subagentTaskPreview?.length).toBe(120);
	});
});

describe("chainid", () => {
	test("identifier + tail marker survive encode/decode alongside edges", () => {
		const tag: TaskTag = {
			sessionId: "s-1",
			completion: "follow-up",
			completionInstruction: "tail",
			chainAfter: [7],
			chainId: "abc123",
			isTail: true,
		};
		const label = encode(tag)!;
		expect(label).toContain("chainid:abc123");
		expect(label).toContain("tail:1");
		expect(decode(label)).toEqual(tag);
	});

	test("non-tail link carries no tail marker", () => {
		const label = encode({ sessionId: "s", completion: "silent", chainId: "abc123" })!;
		expect(label).toContain("chainid:abc123");
		expect(label).not.toContain("tail:");
		const out = decode(label);
		expect(out.chainId).toBe("abc123");
		expect(out.isTail).toBeUndefined();
	});

	test("malformed identifier degrades without throwing, other fields intact", () => {
		expect(decode("pi-session:s;completion:follow-up;chainid:bad!id;chain:7")).toEqual({
			sessionId: "s",
			completion: "follow-up",
			chainAfter: [7],
		});
		expect(decode("pi-session:s;completion:follow-up;tail:bogus")).toEqual({
			sessionId: "s",
			completion: "follow-up",
		});
		expect(decode(42)).toEqual({ completion: "follow-up" });
	});

	test("minted identifiers differ and match the valid pattern", () => {
		const a = mintChainId();
		const b = mintChainId();
		expect(a).not.toBe(b);
		expect(isValidChainId(a)).toBe(true);
		expect(isValidChainId(b)).toBe(true);
		expect(isValidChainId("")).toBe(false);
		expect(isValidChainId("bad;id")).toBe(false);
	});

	test("overlong identifier truncates per codec rules", () => {
		const long = "x".repeat(200);
		const label = encode({ sessionId: "s", chainId: long })!;
		expect(decode(label).chainId?.length).toBe(64);
	});
});

describe("priority", () => {
	test("valid range passes through, out-of-range drops", () => {
		expect(parsePriority(undefined)).toBeUndefined();
		expect(parsePriority(0)).toBe(0);
		expect(parsePriority(50)).toBe(50);
		expect(parsePriority(100)).toBe(100);
		expect(parsePriority(-1)).toBeUndefined();
		expect(parsePriority(101)).toBeUndefined();
		expect(parsePriority(1.5)).toBeUndefined();
		expect(parsePriority("50" as unknown as number)).toBeUndefined();
		expect(parsePriority(NaN)).toBeUndefined();
	});

	test("priorityArgs builds CLI args only when valid", () => {
		expect(priorityArgs(undefined)).toEqual([]);
		expect(priorityArgs(50)).toEqual(["--priority", "50"]);
		expect(priorityArgs(0)).toEqual(["--priority", "0"]);
	});
});

describe("delay", () => {
	test("non-empty expression passes through, empties drop", () => {
		expect(parseDelay(undefined)).toBeUndefined();
		expect(parseDelay("10 seconds")).toBe("10 seconds");
		expect(parseDelay("3h")).toBe("3h");
		expect(parseDelay("2026-04-01T18:30:00")).toBe("2026-04-01T18:30:00");
		expect(parseDelay("")).toBeUndefined();
		expect(parseDelay("   ")).toBeUndefined();
		expect(parseDelay(42 as unknown as string)).toBeUndefined();
		expect(parseDelay(null as unknown as string)).toBeUndefined();
	});

	test("semicolons are sanitized so they cannot break addArgs", () => {
		const evil = "10s" + String.fromCharCode(59) + " echo hi";
		expect(parseDelay(evil)).toBe("10s, echo hi");
	});

	test("delayArgs builds CLI args only when present", () => {
		expect(delayArgs(undefined)).toEqual([]);
		expect(delayArgs("10 seconds")).toEqual(["--delay", "10 seconds"]);
	});
});

describe("hold-removed", () => {
	test("dispatch rejects hold with migration error", () => {
		expect(() => parseCompletionMode("hold")).toThrow(/was removed.*chain:"new"/);
		// Old hold label still decodes (compat: preserved so Delivery maps it
		// to silent-with-output per U6 migration) but dispatch would reject.
		expect(decode("pi-session:s;completion:hold")).toEqual({
			sessionId: "s",
			completion: "hold",
		});
	});
});

describe("malformed labels", () => {
	test("never throws, degrades to follow-up", () => {
		expect(decode("no-prefix-at-all")).toEqual({ completion: "follow-up" });
		expect(decode("pi-session:;completion:bogus")).toEqual({ completion: "follow-up" });
		expect(decode("pi-session:s;completion:follow-up;chain:abc,,12")).toEqual({
			sessionId: "s",
			completion: "follow-up",
			chainAfter: [0, 12],
		});
		// Compat note: "" decodes to 0 (Number("") === 0); "abc" dropped.
		expect(decode(42)).toEqual({ completion: "follow-up" });
	});
});
