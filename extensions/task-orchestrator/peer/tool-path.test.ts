// tool-path.test.ts
//
// The mirror of the SDK's file-tool path rules, pinned against the SDK
// itself.
//
// The SDK does not export `resolveToCwd` and its package exports block a
// deep import, so the rules are mirrored in `tool-path.ts`. A mirror
// drifts silently unless something compares it with the original, so the
// first test does exactly that: it resolves the same paths with the SDK's
// own resolver and requires the same answers.

import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

import { normalizeToolPath, resolveToolPath } from "./tool-path.ts";

/** The SDK's own resolver, loaded from the installed package. */
async function sdkResolver(): Promise<(path: string, cwd: string) => string> {
	const pkg = Bun.resolveSync("@earendil-works/pi-coding-agent/package.json", process.cwd());
	const dir = pkg.slice(0, pkg.lastIndexOf("/"));
	const mod = (await import(`file://${dir}/dist/core/tools/path-utils.js`)) as {
		resolveToCwd: (path: string, cwd: string) => string;
	};
	return mod.resolveToCwd;
}

describe("the tool path mirror", () => {
	test("it matches the SDK's own resolver", async () => {
		const resolveToCwd = await sdkResolver();
		const cwd = "/work";
		const spellings = [
			"a.ts",
			"@a.ts",
			"~/a.ts",
			"~",
			"/abs/a.ts",
			"./a.ts",
			"../a.ts",
			"sub/@x.ts",
			"file:///tmp/f.ts",
			"a\u00A0b.ts",
			"sub dir/a.ts",
			"dir\\file.ts",
			"",
		];
		for (const spelling of spellings) {
			expect(resolveToolPath(spelling, cwd)).toBe(resolveToCwd(spelling, cwd));
		}
	});

	test("it matches the SDK's own resolver for the home directory", async () => {
		const resolveToCwd = await sdkResolver();
		const home = homedir();
		for (const spelling of ["~/a.ts", "~"]) {
			expect(resolveToolPath(spelling, "/work", { home })).toBe(resolveToCwd(spelling, "/work"));
		}
	});

	test("a leading at-prefix names the file the tool writes", () => {
		expect(resolveToolPath("@a.ts", "/work")).toBe("/work/a.ts");
		expect(resolveToolPath("a.ts", "/work")).toBe("/work/a.ts");
	});

	test("a leading tilde names the home directory", () => {
		expect(resolveToolPath("~/a.ts", "/work", { home: "/home/u" })).toBe("/home/u/a.ts");
		expect(resolveToolPath("~", "/work", { home: "/home/u" })).toBe("/home/u");
	});

	test("a unicode space folds to a plain space", () => {
		expect(resolveToolPath("a\u00A0b.ts", "/work")).toBe("/work/a b.ts");
	});

	test("a file URL names the path it points at", () => {
		expect(resolveToolPath("file:///tmp/f.ts", "/work")).toBe("/tmp/f.ts");
	});

	test("an absolute path ignores the working directory", () => {
		expect(resolveToolPath("/abs/a.ts", "/work")).toBe("/abs/a.ts");
	});

	test("a relative path resolves against the working directory", () => {
		expect(resolveToolPath("./a.ts", "/work")).toBe("/work/a.ts");
		expect(resolveToolPath("sub/a.ts", "/work")).toBe("/work/sub/a.ts");
	});

	test("a windows shell path names the drive", () => {
		expect(normalizeToolPath("/c/work/a.ts", "/home/u", "win32")).toBe("C:\\work\\a.ts");
		expect(normalizeToolPath("/mnt/c/work/a.ts", "/home/u", "win32")).toBe("C:\\work\\a.ts");
	});

	test("a windows home path expands", () => {
		// The SDK joins with the platform's `join`, so on Windows the
		// result carries backslashes.
		expect(normalizeToolPath("~\\a.ts", "/home/u", "win32")).toBe(win32.join("/home/u", "a.ts"));
	});

	test("the at-prefix is stripped only at the start", () => {
		expect(resolveToolPath("sub/@x.ts", "/work")).toBe("/work/sub/@x.ts");
	});
});
