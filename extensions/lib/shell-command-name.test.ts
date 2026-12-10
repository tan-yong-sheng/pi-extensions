// lib/shell-command-name.test.ts — the leaf's own contract.
//
// These three answers decide what command a word names, and a guard's
// block/allow outcome follows from them. They are pinned here, in the
// module that owns them, so a later edit cannot quietly change which
// commands the guards recognize.

import { describe, expect, test } from "bun:test";
import { base, baseName, isAssignment } from "./shell-command-name.ts";

describe("base", () => {
	test("takes the last path segment", () => {
		expect(base("git")).toBe("git");
		expect(base("/usr/bin/git")).toBe("git");
		expect(base("/usr/local/bin/gh")).toBe("gh");
	});

	test("drops a trailing .exe so Windows spellings read as the command", () => {
		expect(base("git.exe")).toBe("git");
		expect(base("/usr/bin/git.exe")).toBe("git");
		expect(base("cd.exe")).toBe("cd");
	});

	test("keeps a backslash path whole, as a Windows path has no / to split on", () => {
		expect(base("C:\\bin\\cd")).toBe("C:\\bin\\cd");
	});

	test("does not strip .exe from the middle of a name", () => {
		expect(base("git.exe.bak")).toBe("git.exe.bak");
	});
});

describe("baseName", () => {
	test("answers exactly what base answers", () => {
		// The two used to diverge, and the divergence was a hole in the
		// branch-move guard: `git.exe switch feat` matched no branch move
		// and slipped past a guard that `git switch feat` does not.
		for (const word of [
			"git",
			"git.exe",
			"/usr/bin/git",
			"/usr/bin/git.exe",
			"cd.exe",
			"C:\\bin\\cd",
			"git.exe.bak",
			"",
		]) {
			expect(baseName(word)).toBe(base(word));
		}
	});

	test("still reads a path as its last segment", () => {
		expect(baseName("/usr/bin/gh")).toBe("gh");
	});
});

describe("isAssignment", () => {
	test("recognises a NAME=value word", () => {
		expect(isAssignment("GIT_DIR=/tmp")).toBe(true);
		expect(isAssignment("_X=1")).toBe(true);
		expect(isAssignment("a=1")).toBe(true);
	});

	test("rejects a word that is not an assignment", () => {
		expect(isAssignment("git")).toBe(false);
		expect(isAssignment("1X=1")).toBe(false);
		expect(isAssignment("-X=1")).toBe(false);
		expect(isAssignment("=1")).toBe(false);
		expect(isAssignment("")).toBe(false);
	});
});
