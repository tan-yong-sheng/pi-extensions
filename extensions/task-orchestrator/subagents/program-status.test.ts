// program-status.test.ts — the OSC 7501 encoder, byte for byte.

import { describe, expect, test } from "bun:test";
import {
	encodeProgramStatusText,
	formatProgramStatus,
	isValidProgramStatusId,
	programStatusId,
	sanitizeProgramStatusText,
} from "./program-status.ts";

describe("program status encoding", () => {
	test("a working record carries state, id and app", () => {
		const report = formatProgramStatus({ state: "working", id: "subagents/42", title: "scout", msg: "Running" });
		expect(report).toStartWith("\x1b]7501;");
		expect(report).toEndWith("\x1b\\");
		expect(report).toContain("state=working");
		expect(report).toContain("id=subagents/42");
		expect(report).toContain("app=pi-bg-tasks");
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
		const report = formatProgramStatus({ state: "clear", id: "subagents/42" });
		expect(report).toContain("state=clear");
		expect(report).toContain("id=subagents/42");
		expect(report).not.toContain("app=");
		expect(report).not.toContain("msg=");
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

	test("an invalid id is refused", () => {
		expect(() => formatProgramStatus({ state: "working", id: "bad id" })).toThrow(/invalid program-status id/);
	});

	test("the run key is sanitized into a valid segment", () => {
		expect(programStatusId("42")).toBe("subagents/42");
		expect(programStatusId("pueue:42")).toBe("subagents/pueue-42");
		expect(isValidProgramStatusId(programStatusId("x".repeat(80)))).toBe(true);
	});
});
