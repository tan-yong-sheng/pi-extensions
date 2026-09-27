import { describe, expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { bgTasksTmpDir } from "./task-state.ts";

describe("bgTasksTmpDir", () => {
	test("creates an owner-only directory", () => {
		const dir = bgTasksTmpDir();
		const stat = lstatSync(dir);
		expect(stat.isDirectory()).toBe(true);
		expect(stat.mode & 0o777).toBe(0o700);
		const uid = process.getuid?.();
		if (typeof uid === "number") expect(stat.uid).toBe(uid);
	});
});
