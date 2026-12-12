// program-status.test.ts — the OSC 7501 encoder, byte for byte.

import { describe, expect, test } from "bun:test";
import {
	encodeProgramStatusText,
	formatProgramStatus,
	isValidProgramStatusId,
	MAX_MSG_BYTES,
	MAX_TITLE_BYTES,
	programStatusId,
	sanitizeProgramStatusText,
} from "./program-status.ts";

/** Pull one base64 field out of an emitted record and decode it. */
function decodeField(report: string, field: string): string {
	const match = new RegExp(`:${field}=([^:\\x1b]*)`).exec(report);
	if (!match) throw new Error(`no ${field} in ${report}`);
	return Buffer.from(match[1]!, "base64").toString("utf8");
}

describe("program status encoding", () => {
	test("a working record carries state, id, app, title and msg in order", () => {
		const report = formatProgramStatus({ state: "working", id: "subagents/42", title: "scout", msg: "Running" });
		expect(report).toBe(
			"\x1b]7501;state=working:id=subagents/42:app=pi-bg-tasks:title=c2NvdXQ=:msg=UnVubmluZw==\x1b\\",
		);
	});

	test("title and msg are base64 UTF-8", () => {
		const report = formatProgramStatus({ state: "working", id: "subagents/1", title: "scout", msg: "Running" });
		const title = Buffer.from("scout", "utf8").toString("base64");
		expect(report).toContain(`title=${title}`);
		expect(report).toContain(`msg=${Buffer.from("Running", "utf8").toString("base64")}`);
	});

	test("a non-ASCII message survives the round trip", () => {
		const text = "wörk ✓";
		const encoded = encodeProgramStatusText(text, 2048);
		expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(text);
	});

	test("a clear record carries no app and no text", () => {
		const report = formatProgramStatus({ state: "clear", id: "subagents/42", title: "scout", msg: "Running" });
		expect(report).toContain("state=clear");
		expect(report).toContain("id=subagents/42");
		expect(report).not.toContain("app=");
		expect(report).not.toContain("title=");
		expect(report).not.toContain("msg=");
	});

	test("the title limit is enforced at the boundary", () => {
		// 192 bytes fits, 193 does not. The emitted field is base64, so
		// the decoded text is what carries the limit.
		const atLimit = formatProgramStatus({ state: "working", id: "subagents/1", title: "x".repeat(MAX_TITLE_BYTES) });
		const overLimit = formatProgramStatus({ state: "working", id: "subagents/1", title: "x".repeat(MAX_TITLE_BYTES + 1) });
		expect(decodeField(atLimit, "title")).toHaveLength(MAX_TITLE_BYTES);
		expect(decodeField(overLimit, "title")).toHaveLength(MAX_TITLE_BYTES);
	});

	test("the message limit is enforced at the boundary", () => {
		const atLimit = formatProgramStatus({ state: "working", id: "subagents/1", msg: "x".repeat(MAX_MSG_BYTES) });
		const overLimit = formatProgramStatus({ state: "working", id: "subagents/1", msg: "x".repeat(MAX_MSG_BYTES + 1) });
		expect(decodeField(atLimit, "msg")).toHaveLength(MAX_MSG_BYTES);
		expect(decodeField(overLimit, "msg")).toHaveLength(MAX_MSG_BYTES);
	});

	test("a multi-byte character is never cut in half", () => {
		// "é" is two bytes, so 192 bytes is 96 characters exactly; one
		// more byte must drop the whole character, not half of it.
		const title = "é".repeat(MAX_TITLE_BYTES / 2 + 1);
		const report = formatProgramStatus({ state: "working", id: "subagents/1", title });
		const decoded = decodeField(report, "title");
		expect(Buffer.byteLength(decoded, "utf8")).toBe(MAX_TITLE_BYTES);
		expect(decoded).toBe("é".repeat(MAX_TITLE_BYTES / 2));
		expect(decoded.includes("�")).toBe(false);
	});

	test("kind is only emitted with blocked", () => {
		const blocked = formatProgramStatus({ state: "blocked", id: "subagents/1", kind: "question" });
		expect(blocked).toContain("kind=question");
		const working = formatProgramStatus({ state: "working", id: "subagents/1", kind: "question" });
		expect(working).not.toContain("kind=");
	});

	test("control characters are replaced", () => {
		expect(sanitizeProgramStatusText("a\u0007b\u001fc")).toBe("a b c");
	});

	test("text is truncated on a UTF-8 boundary", () => {
		const encoded = encodeProgramStatusText("é".repeat(10), 5);
		expect(Buffer.from(encoded, "base64").toString("utf8")).toBe("éé");
	});

	test("ids are validated per segment", () => {
		expect(isValidProgramStatusId("subagents/42")).toBe(true);
		expect(isValidProgramStatusId("subagents/")).toBe(false);
		expect(isValidProgramStatusId("sub agents")).toBe(false);
		expect(isValidProgramStatusId(`subagents/${"x".repeat(33)}`)).toBe(false);
		expect(isValidProgramStatusId(`subagents/${"x".repeat(32)}`)).toBe(true);
	});

	test("the whole-id byte limit is enforced", () => {
		// A segment is at most 32 bytes, so the 128-byte whole-id limit is
		// only reachable with several segments. This id is exactly 128
		// bytes: "s/" + 32 + "/" + 32 + "/" + 32 + "/" + 27.
		const atLimit = `s/${"x".repeat(32)}/${"y".repeat(32)}/${"z".repeat(32)}/${"w".repeat(27)}`;
		expect(Buffer.byteLength(atLimit, "utf8")).toBe(128);
		expect(isValidProgramStatusId(atLimit)).toBe(true);
		expect(isValidProgramStatusId(`${atLimit}w`)).toBe(false);
	});

	test("the depth limit is enforced", () => {
		// Eight segments are allowed: the namespace root plus seven below.
		const seven = Array.from({ length: 7 }, () => "s").join("/");
		const eight = Array.from({ length: 8 }, () => "s").join("/");
		expect(isValidProgramStatusId(`subagents/${seven}`)).toBe(true);
		expect(isValidProgramStatusId(`subagents/${eight}`)).toBe(false);
	});

	test("an invalid id is refused", () => {
		expect(() => formatProgramStatus({ state: "working", id: "bad id" })).toThrow(/invalid program-status id/);
	});

	test("only a child id of the namespace is emitted", () => {
		// The namespace root alone is not a valid target: a clear removes
		// the addressed record AND everything beneath it, so clearing
		// "subagents" would erase every child record at once.
		expect(() => formatProgramStatus({ state: "clear", id: "subagents" })).toThrow(/invalid program-status id/);
		expect(() => formatProgramStatus({ state: "working", id: "other/42" })).toThrow(/invalid program-status id/);
	});

	test("an unrepresentable run key is refused", () => {
		// The segment alphabet has no escape, so a key that does not fit
		// cannot be encoded losslessly. Rewriting it would make two
		// distinct runs share one record id.
		expect(programStatusId("42")).toBe("subagents/42");
		expect(programStatusId("pueue:42")).toBeUndefined();
		expect(programStatusId("")).toBeUndefined();
		expect(programStatusId("x".repeat(33))).toBeUndefined();
		expect(programStatusId("x".repeat(32))).toBe("subagents/" + "x".repeat(32));
	});

	test("a run key with a line terminator is refused", () => {
		// In JavaScript `$` also matches just before a trailing line
		// terminator, so an id built with `^...$` would accept "abc\n" and
		// put a raw newline inside the OSC sequence.
		expect(programStatusId("abc\n")).toBeUndefined();
		expect(programStatusId("abc\r")).toBeUndefined();
		expect(isValidProgramStatusId("subagents/abc\n")).toBe(false);
		expect(isValidProgramStatusId("subagents/abc\r")).toBe(false);
	});
});
