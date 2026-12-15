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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { pathToFileURL } from "node:url";

import { normalizeToolPath, resolveToolPath } from "./tool-path.ts";

/** The SDK's own resolver, loaded from the installed package. */
async function sdkResolver(): Promise<(path: string, cwd: string) => string> {
	const pkg = Bun.resolveSync("@earendil-works/pi-coding-agent/package.json", process.cwd());
	const mod = (await import(pathToFileURL(join(dirname(pkg), "dist/core/tools/path-utils.js")).href)) as {
		resolveToCwd: (path: string, cwd: string) => string;
	};
	return mod.resolveToCwd;
}

/** The SDK's own Windows helper, loaded from the installed package.
 *
 * The SDK applies the Windows rules by the platform it runs on, so the
 * whole resolver cannot be asked for them on another platform. This one
 * helper is platform-independent, so the drive rewrite can be pinned
 * against the SDK here. */
async function sdkWindowsHelper(): Promise<(value: string) => string> {
	const pkg = Bun.resolveSync("@earendil-works/pi-coding-agent/package.json", process.cwd());
	const mod = (await import(pathToFileURL(join(dirname(pkg), "dist/utils/paths.js")).href)) as {
		normalizeWindowsShellPath: (value: string) => string;
	};
	return mod.normalizeWindowsShellPath;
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
			"a\u1680b.ts",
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

	test("it matches the SDK's own Windows helper for the drive rewrite", async () => {
		// The SDK applies the Windows rules by the platform it runs on, so
		// the whole resolver cannot be asked for them on another platform.
		// This one helper is platform-independent, so the drive rewrite can
		// be pinned against the SDK here.
		const normalizeWindowsShellPath = await sdkWindowsHelper();
		for (const spelling of ["/c/work/a.ts", "/mnt/c/work/a.ts", "/cygdrive/c/a.ts", "a.ts"]) {
			expect(normalizeToolPath(spelling, "C:\\Users\\u", "win32")).toBe(
				normalizeWindowsShellPath(spelling),
			);
		}
	});

	test("a leading at-prefix names the file the tool writes", () => {
		expect(resolveToolPath("@a.ts", "/work")).toBe("/work/a.ts");
		expect(resolveToolPath("a.ts", "/work")).toBe("/work/a.ts");
	});

	test("a leading at-prefix is stripped even when the literal path exists", async () => {
		// The SDK strips a leading `@` unconditionally - the rule does not
		// depend on whether the literal path is there. A mirror that
		// stripped only when the literal path was ABSENT would still pass
		// every test that resolves against a directory where nothing
		// exists, so the rule is pinned against a directory where the
		// literal spelling really is a file.
		const cwd = mkdtempSync(join(tmpdir(), "tool-path-"));
		try {
			// The literal spelling really is a file, so an
			// existence-dependent strip would keep the `@` and name a
			// different file.
			mkdirSync(join(cwd, "@dir"));
			writeFileSync(join(cwd, "@dir", "x.ts"), "");
			mkdirSync(join(cwd, "dir"));
			writeFileSync(join(cwd, "dir", "x.ts"), "");
			expect(resolveToolPath("@dir/x.ts", cwd)).toBe(join(cwd, "dir", "x.ts"));
			// And the SDK agrees.
			const resolveToCwd = await sdkResolver();
			expect(resolveToolPath("@dir/x.ts", cwd)).toBe(resolveToCwd("@dir/x.ts", cwd));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a leading tilde names the home directory", () => {
		expect(resolveToolPath("~/a.ts", "/work", { home: "/home/u" })).toBe("/home/u/a.ts");
		expect(resolveToolPath("~", "/work", { home: "/home/u" })).toBe("/home/u");
	});

	test("a unicode space folds to a plain space", () => {
		expect(resolveToolPath("a\u00A0b.ts", "/work")).toBe("/work/a b.ts");
	});

	test("the ogham space is not folded, because the SDK does not fold it", async () => {
		// `U+1680` is not in the SDK's space class. A mirror that folded
		// it would name a different file than the tool writes, which is
		// the same collision miss and denylist hole this module exists to
		// close. The SDK's own resolver decides, and the pin above carries
		// the same spelling.
		const resolveToCwd = await sdkResolver();
		const ogham = "a\u1680b.ts";
		expect(resolveToolPath(ogham, "/work")).toBe(resolveToCwd(ogham, "/work"));
		expect(resolveToolPath(ogham, "/work")).toBe("/work/a\u1680b.ts");
	});

	test("a file URL converts with the rules of the platform asked for", () => {
		// `fileURLToPath` applies the host platform's rules unless it is
		// told otherwise, so the `platform` option must be passed through
		// to it. Without that, the Windows half of the mirror would never
		// be exercised for a URL.
		expect(resolveToolPath("file:///C:/dir/f.ts", "/work", { platform: "win32" })).toBe(
			"C:\\dir\\f.ts",
		);
		expect(resolveToolPath("file:///tmp/f.ts", "/work", { platform: "linux" })).toBe(
			"/tmp/f.ts",
		);
		// A host is a UNC share on Windows, and is not addressable at all
		// on POSIX - where the SDK's own converter refuses it. The mirror
		// names no path on POSIX and the UNC path on Windows.
		expect(resolveToolPath("file://server/share/f.ts", "/work", { platform: "win32" })).toBe(
			"\\\\server\\share\\f.ts",
		);
		expect(resolveToolPath("file://server/share/f.ts", "/work", { platform: "linux" })).toBeUndefined();
		// A URL with an encoded separator is refused by Node's own
		// converter, on both platforms. The mirror refuses it too.
		expect(resolveToolPath("file:///C:/dir%2Fsub/f.ts", "/work", { platform: "win32" })).toBeUndefined();
		expect(resolveToolPath("file:///dir%2Fsub/f.ts", "/work", { platform: "linux" })).toBeUndefined();
	});

	test("a malformed file URL names no path", async () => {
		// The SDK throws on it. The mirror must not turn it into a path,
		// because a guard would then publish or compare a file that was
		// never written - but it must not throw either, because the guards
		// call it on whatever the model wrote, before the tool has run.
		const resolveToCwd = await sdkResolver();
		let sdkError: unknown;
		try {
			resolveToCwd("file://not a url/", "/work");
		} catch (error) {
			sdkError = error;
		}
		expect(sdkError).toBeInstanceOf(TypeError);
		expect(resolveToolPath("file://not a url/", "/work")).toBeUndefined();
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
