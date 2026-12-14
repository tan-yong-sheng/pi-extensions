// win-acl.test.ts
//
// The Windows isolation the POSIX mode bits give on Linux (ADR-0016).
//
// The `icacls` output is parsed here so the rule is testable on any host:
// the parsers are pure, so the ACL rule is checked without a Windows
// machine.

import { describe, expect, test } from "bun:test";
import { isPrivateAcl, parseAcl } from "./win-acl.ts";

describe("the Windows ACL", () => {
	test("the icacls output is parsed into principals and rights", () => {
		const output = [
			"C:\\peers NT AUTHORITY\\SYSTEM:(I)(F)",
			"        BUILTIN\\Administrators:(I)(F)",
			"        alice:(F)",
			"",
		].join("\r\n");
		const entries = parseAcl(output, "C:\\peers");
		expect(entries.map((entry) => entry.principal)).toEqual([
			"NT AUTHORITY\\SYSTEM",
			"BUILTIN\\Administrators",
			"alice",
		]);
		expect(entries[0].inherited).toBe(true);
		expect(entries[2].inherited).toBe(false);
		expect(entries.every((entry) => entry.rights.includes("F"))).toBe(true);
	});

	test("an ACL that grants the user alone is private", () => {
		const entries = parseAcl(
			["C:\\peers NT AUTHORITY\\SYSTEM:(I)(F)", "        alice:(F)"].join("\r\n"),
			"C:\\peers",
		);
		expect(isPrivateAcl(entries, "alice")).toBe(true);
	});

	test("an ACL that grants another user is not private", () => {
		const entries = parseAcl(
			["C:\\peers NT AUTHORITY\\SYSTEM:(I)(F)", "        alice:(F)", "        bob:(F)"].join("\r\n"),
			"C:\\peers",
		);
		expect(isPrivateAcl(entries, "alice")).toBe(false);
	});

	test("the system accounts do not make an ACL public", () => {
		const entries = parseAcl(
			[
				"C:\\peers NT AUTHORITY\\SYSTEM:(I)(F)",
				"        BUILTIN\\Administrators:(I)(F)",
				"        CREATOR OWNER:(I)(F)",
				"        alice:(F)",
			].join("\r\n"),
			"C:\\peers",
		);
		expect(isPrivateAcl(entries, "alice")).toBe(true);
	});

	test("a shared group makes an ACL public", () => {
		const entries = parseAcl(
			["C:\\peers BUILTIN\\Users:(I)(F)", "        alice:(F)"].join("\r\n"),
			"C:\\peers",
		);
		expect(isPrivateAcl(entries, "alice")).toBe(false);
	});

	test("the user is matched case-insensitively and by machine name", () => {
		expect(isPrivateAcl(parseAcl("C:\\peers ALICE:(F)", "C:\\peers"), "alice")).toBe(true);
		expect(isPrivateAcl(parseAcl("C:\\peers HOST\\alice:(F)", "C:\\peers"), "alice")).toBe(true);
	});

	test("an empty ACL is not private", () => {
		expect(isPrivateAcl([], "alice")).toBe(false);
	});
});
