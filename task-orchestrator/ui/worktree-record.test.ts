import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmdirSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryWorktreeRegistry } from "../dispatch/worktree.ts";
import { findWorktreeRecord } from "./worktree-record.ts";

describe("findWorktreeRecord", () => {
	test("joins a symlinked task path to its canonical registry record", () => {
		const root = mkdtempSync(join(tmpdir(), "bg-worktree-"));
		const target = join(root, "real");
		const link = join(root, "link");
		mkdirSync(target);
		symlinkSync(target, link);
		try {
			const store = memoryWorktreeRegistry([{
				slug: "example",
				path: target,
				branch: "worktree-example",
				owner: "task",
				createdMs: 1,
			}]);

			expect(findWorktreeRecord(link, store)?.path).toBe(target);
		} finally {
			unlinkSync(link);
			rmdirSync(target);
			rmdirSync(root);
		}
	});
});
